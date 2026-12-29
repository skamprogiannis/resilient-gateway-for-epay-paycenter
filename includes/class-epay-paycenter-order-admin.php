<?php
/**
 * Native payment evidence panel for legacy and HPOS order editors.
 *
 * @package EpayPaycenter
 */

defined( 'ABSPATH' ) || exit;

/**
 * Shows the current order's attempts and review actions in either editor.
 *
 * @phpstan-import-type OrderEvidence from Epay_Paycenter_Order_Evidence
 * @phpstan-import-type UnverifiedEvidence from Epay_Paycenter_Order_Evidence
 * @phpstan-import-type ReviewCase from Epay_Paycenter_Review
 */
final class Epay_Paycenter_Order_Admin {
	/** Register both supported order editors. */
	public static function init(): void {
		add_action( 'add_meta_boxes', array( __CLASS__, 'register' ), 10, 2 );
	}

	/**
	 * Use the native screen identity instead of assuming post storage.
	 *
	 * @param string                $screen_id Native editor screen.
	 * @param WP_Post|WC_Order|null $editor Editor subject.
	 */
	public static function register( string $screen_id, $editor ): void {
		if ( ! current_user_can( 'manage_woocommerce' ) ) {
			return;
		}
		if ( ! in_array( $screen_id, array( 'shop_order', wc_get_page_screen_id( 'shop-order' ) ), true ) || ! ( $editor instanceof WP_Post || $editor instanceof WC_Order ) ) {
			return;
		}
		$order = $editor instanceof WC_Order ? $editor : wc_get_order( $editor->ID );
		if ( ! $order instanceof WC_Order || ( EPAY_PAYCENTER_GATEWAY_ID !== $order->get_payment_method() && '' === (string) $order->get_meta( '_epay_merchant_reference', true ) ) ) {
			return;
		}
		foreach ( array_unique( array( 'shop_order', wc_get_page_screen_id( 'shop-order' ) ) ) as $screen ) {
			add_meta_box( 'epay-order-payment', __( 'ePay payment', 'resilient-gateway-for-epay-paycenter' ), array( __CLASS__, 'render' ), $screen, 'normal', 'high' );
		}
	}

	/**
	 * Normalize the legacy post and HPOS order editor contracts.
	 *
	 * @param WP_Post|WC_Order $editor Editor's order or post.
	 */
	public static function render( $editor ): void {
		$order = $editor instanceof WC_Order ? $editor : wc_get_order( $editor->ID );
		if ( ! $order instanceof WC_Order || ! current_user_can( 'manage_woocommerce' ) || ! current_user_can( 'edit_shop_order', $order->get_id() ) ) {
			return;
		}
		echo '<div class="epay-order-payment">';
		try {
			$attempts = Epay_Paycenter_Order_Evidence::for_order( $order );
		} catch ( RuntimeException $error ) {
			Epay_Paycenter_Review_Admin::unavailable();
			echo '</div>';
			return;
		}
		if ( ! $attempts ) {
			echo '<p>' . esc_html__( 'No ePay attempts recorded for this order.', 'resilient-gateway-for-epay-paycenter' ) . '</p>';
			self::reviews( self::open_cases( $order ) );
			echo '</div>';
			return;
		}
		$cases  = self::open_cases( $order );
		$latest = array_shift( $attempts );
		$shown  = self::attempt( $latest, $order, self::has_payment_exception( $cases, $latest['reference'] ) );
		self::reviews( $cases, $attempts ? '' : $latest['reference'], 'warning' === $shown );
		if ( $attempts ) {
			// Do not hide the paid attempt behind a newer one without a result.
			$paid_earlier = ! $latest['settled'] && in_array( true, array_column( $attempts, 'settled' ), true );
			echo '<details' . ( $paid_earlier ? ' open' : '' ) . '><summary>' . esc_html__( 'Earlier attempts', 'resilient-gateway-for-epay-paycenter' ) . ' (' . count( $attempts ) . ')</summary>';
			foreach ( $attempts as $attempt ) {
				self::attempt( $attempt, $order, self::has_payment_exception( $cases, $attempt['reference'] ) );
			}
			echo '</details>';
		}
		echo '</div>';
	}

	/**
	 * Lead with the outcome, then the reference, AdminTool route and evidence.
	 *
	 * @param array    $attempt Non-secret evidence.
	 * @param WC_Order $order Current order.
	 * @param bool     $needs_review Whether a confirmed payment still has an open exception.
	 * @phpstan-param OrderEvidence $attempt
	 * @return string Notice type shown.
	 */
	private static function attempt( array $attempt, WC_Order $order, bool $needs_review ): string {
		$unknown = __( 'Not recorded', 'resilient-gateway-for-epay-paycenter' );
		$outcome = self::outcome( $attempt, $order, $needs_review );
		echo '<div class="epay-attempt"><div class="notice notice-' . esc_attr( $outcome['type'] ) . ' inline epay-outcome"><p><strong>' . esc_html( $outcome['title'] ) . '</strong></p><p>' . esc_html( $outcome['detail'] ) . '</p></div>';
		echo '<div class="epay-attempt-actions">';
		Epay_Paycenter_Review_Admin::reference( $attempt['reference'] );
		echo '<div class="epay-attempt-links">';
		if ( '' !== $attempt['detail_url'] ) {
			echo '<a class="button button-small" href="' . esc_url( $attempt['detail_url'] ) . '" target="_blank" rel="noopener noreferrer">' . esc_html__( 'View transaction', 'resilient-gateway-for-epay-paycenter' ) . '</a> ';
		}
		echo '<a class="button button-small" href="' . esc_url( $attempt['search_url'] ) . '" target="_blank" rel="noopener noreferrer">' . esc_html__( 'Open AdminTool', 'resilient-gateway-for-epay-paycenter' ) . '</a></div></div>';
		if ( '' === $attempt['detail_url'] ) {
			echo '<p class="description">' . esc_html( self::search_help( $attempt['issued_at'] ) ) . '</p>';
		}
		$currency = Epay_Paycenter_Currencies::to_numeric( $order->get_currency() ) === $attempt['currency_code'] ? $order->get_currency() : 'ISO ' . $attempt['currency_code'];
		$fields   = array(
			__( 'Sent to ePay', 'resilient-gateway-for-epay-paycenter' ) => self::local_time( $attempt['issued_at'] ),
			__( 'Attempt amount', 'resilient-gateway-for-epay-paycenter' ) => '' !== $attempt['amount'] ? $attempt['amount'] . ' ' . $currency : '',
			__( 'Payment method', 'resilient-gateway-for-epay-paycenter' ) => 'iris' === $attempt['method'] ? 'IRIS' : ( 'card' === $attempt['method'] ? __( 'Card', 'resilient-gateway-for-epay-paycenter' ) : '' ),
			__( 'Verified ePay result', 'resilient-gateway-for-epay-paycenter' ) => $attempt['bank_status'] . ( '' !== $attempt['response_code'] ? ' / ' . $attempt['response_code'] : '' ),
			__( 'Automatic checks', 'resilient-gateway-for-epay-paycenter' ) => self::checks_text( $attempt ),
		);
		if ( null !== $attempt['unverified'] ) {
			$fields[ __( 'Unverified ePay message', 'resilient-gateway-for-epay-paycenter' ) ] = self::unverified_text( $attempt['unverified'] );
		}
		echo '<dl>';
		foreach ( $fields as $label => $value ) {
			echo '<div><dt>' . esc_html( $label ) . '</dt><dd>' . esc_html( '' === $value ? $unknown : $value ) . '</dd></div>';
		}
		echo '</dl></div>';
		return $outcome['type'];
	}

	/**
	 * State what is known about the payment and what staff should do next.
	 *
	 * Verified evidence and the order's paid state always outrank an unsigned
	 * claim, which can only explain an attempt that has no result.
	 *
	 * @param array    $attempt Non-secret evidence.
	 * @param WC_Order $order Current order.
	 * @param bool     $needs_review Whether this confirmed payment still has an open exception.
	 * @phpstan-param OrderEvidence $attempt
	 * @return array{type:string, title:string, detail:string}
	 */
	private static function outcome( array $attempt, WC_Order $order, bool $needs_review ): array {
		$state     = $attempt['recovery_state'];
		$undecided = in_array( $state, array( '', 'untracked', 'pending', 'unresolved' ), true );
		if ( 'paid_unsettled' === $state ) {
			return array(
				'type'   => 'warning',
				'title'  => __( 'Payment confirmed, order not updated', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'ePay confirmed this payment, but the order update failed. Check the gateway log and order status.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		if ( $attempt['settled'] || 'paid' === $state ) {
			return array(
				'type'   => $needs_review ? 'warning' : 'success',
				'title'  => $needs_review ? __( 'Payment confirmed, needs review', 'resilient-gateway-for-epay-paycenter' ) : __( 'Payment confirmed', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => $attempt['settled'] ? __( 'Recorded paid reference for this order.', 'resilient-gateway-for-epay-paycenter' ) : __( 'ePay confirmed this payment.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		// A signed decline can arrive after the attempt row expired or was pruned.
		// Code 09 may still settle, so it is never treated as final here.
		$signed_decline = $undecided && 'Failure' === $attempt['bank_status'] && ! in_array( $attempt['response_code'], array( '', '9', '09' ), true );
		if ( 'declined' === $state || $signed_decline ) {
			return array(
				'type'   => 'error',
				'title'  => __( 'Payment declined', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'ePay confirmed that this attempt was declined.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		if ( 'local_paid' === $state || $order->is_paid() ) {
			return array(
				'type'   => 'info',
				'title'  => __( 'Order marked as paid', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'No confirmed ePay payment is stored for this attempt.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		$check = __( 'Check AdminTool before treating the order as paid or unpaid.', 'resilient-gateway-for-epay-paycenter' );
		if ( 'query_error' === $state ) {
			return array(
				'type'   => 'warning',
				'title'  => __( 'Check problem', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'The last automatic check did not return a usable result.', 'resilient-gateway-for-epay-paycenter' ) . ' ' . $check,
			);
		}
		$ended = 'unresolved' === $state ? __( 'Automatic checks ended without a final result.', 'resilient-gateway-for-epay-paycenter' ) . ' ' : '';
		if ( null !== $attempt['unverified'] && '' === $attempt['bank_status'] ) {
			$failure = 'Failure' === $attempt['unverified']['status_flag'] || ! in_array( $attempt['unverified']['result_code'], array( '', '0' ), true );
			return array(
				'type'   => 'warning',
				'title'  => $failure ? __( 'Payment not confirmed: failure reported', 'resilient-gateway-for-epay-paycenter' ) : __( 'Payment not confirmed: unverified message received', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'The customer came back with a message that ePay did not sign, so it is not proof.', 'resilient-gateway-for-epay-paycenter' ) . ' ' . $ended . $check,
			);
		}
		if ( '' === $ended && '' !== $attempt['next_check'] ) {
			return array(
				'type'   => 'info',
				'title'  => __( 'Awaiting bank result', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'ePay has not returned a final result. Automatic checks are continuing.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		return array(
			'type'   => 'warning',
			'title'  => __( 'Payment not confirmed', 'resilient-gateway-for-epay-paycenter' ),
			'detail' => ( '' !== $ended ? $ended : __( 'No automatic check is scheduled.', 'resilient-gateway-for-epay-paycenter' ) . ' ' ) . $check,
		);
	}

	/**
	 * Summarize completed and scheduled checks; old orders can lack a record.
	 *
	 * @param array $attempt Non-secret evidence.
	 * @phpstan-param OrderEvidence $attempt
	 */
	private static function checks_text( array $attempt ): string {
		if ( null === $attempt['checks'] ) {
			return '';
		}
		$text = (string) $attempt['checks'];
		if ( '' !== $attempt['last_checked'] ) {
			/* translators: 1: number of automatic checks, 2: local date and time. */
			$text = sprintf( __( '%1$d, last on %2$s', 'resilient-gateway-for-epay-paycenter' ), $attempt['checks'], self::local_time( $attempt['last_checked'] ) );
		}
		if ( '' !== $attempt['next_check'] ) {
			/* translators: %s: local date and time. */
			$text .= ' · ' . sprintf( __( 'next on %s', 'resilient-gateway-for-epay-paycenter' ), self::local_time( $attempt['next_check'] ) );
		}
		return $text;
	}

	/**
	 * Give the AdminTool search its start date; the link cannot pre-fill it.
	 *
	 * @param string $issued_at Stored UTC issue time.
	 */
	private static function search_help( string $issued_at ): string {
		$time = '' !== $issued_at ? strtotime( $issued_at . ' UTC' ) : false;
		$date = false !== $time ? wp_date( 'd/m/Y', $time ) : false;
		$help = false !== $date
			/* translators: %s: start date in AdminTool's day/month/year format. */
			? sprintf( __( 'Sign in to AdminTool, set the start date to %s and search for the reference.', 'resilient-gateway-for-epay-paycenter' ), $date )
			: __( 'Sign in to AdminTool and search for the reference.', 'resilient-gateway-for-epay-paycenter' );
		return $help . ' ' . __( 'Failed 3D Secure checks are listed under error management (Διαχείριση Σφαλμάτων).', 'resilient-gateway-for-epay-paycenter' );
	}

	/**
	 * Show stored UTC times in the shop's timezone and format.
	 *
	 * @param string $utc Stored UTC time.
	 */
	private static function local_time( string $utc ): string {
		$time  = '' !== $utc ? strtotime( $utc . ' UTC' ) : false;
		$local = false !== $time ? wp_date( wc_date_format() . ' ' . wc_time_format(), $time ) : false;
		return false !== $local ? $local : '';
	}

	/**
	 * Combine an unsigned failure's description and codes.
	 *
	 * @param array $claims Unsigned, bounded values.
	 * @phpstan-param UnverifiedEvidence $claims
	 */
	private static function unverified_text( array $claims ): string {
		$parts = array( '' !== $claims['result_description'] ? $claims['result_description'] : $claims['response_description'] );
		$codes = array(
			'ResultCode'   => $claims['result_code'],
			'ResponseCode' => $claims['response_code'],
			'StatusFlag'   => $claims['status_flag'],
			'AuthStatus'   => $claims['auth_status'],
		);
		foreach ( $codes as $name => $value ) {
			$parts[] = '' !== $value ? $name . ' ' . $value : '';
		}
		return implode( ' · ', array_diff( $parts, array( '' ) ) );
	}

	/**
	 * Read this order's unreviewed cases, or null when they cannot be read.
	 *
	 * @param WC_Order $order Only this order's cases belong in its editor.
	 * @return array<string,ReviewCase>|null
	 */
	private static function open_cases( WC_Order $order ): ?array {
		try {
			$cases = Epay_Paycenter_Review::cases( $order->get_id() );
		} catch ( RuntimeException $error ) {
			return null;
		}
		return array_filter(
			$cases,
			static function ( array $review_case ): bool {
				return ! in_array( $review_case['group'], array( 'reviewed', 'resolved' ), true );
			}
		);
	}

	/**
	 * Whether a confirmed payment has an open case; some cases cover the whole order.
	 *
	 * @param array<string,ReviewCase>|null $cases Unreviewed cases.
	 * @param string                        $reference Attempt reference.
	 */
	private static function has_payment_exception( ?array $cases, string $reference ): bool {
		foreach ( $cases ?? array() as $review_case ) {
			if ( 'payments' === $review_case['group'] && in_array( $review_case['item']['reference'], array( '', $reference ), true ) ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Provide in-place acknowledgement without submitting the order form.
	 *
	 * @param array<string,ReviewCase>|null $cases Unreviewed cases, or null if unreadable.
	 * @param string                        $shown_reference Sole attempt already shown above.
	 * @param bool                          $explained Whether its outcome already explains a missing result.
	 */
	private static function reviews( ?array $cases, string $shown_reference = '', bool $explained = false ): void {
		if ( array() === $cases ) {
			return;
		}
		echo '<div class="epay-order-reviews"><h3>' . esc_html__( 'Payment reviews', 'resilient-gateway-for-epay-paycenter' ) . '</h3>';
		if ( null === $cases ) {
			Epay_Paycenter_Review_Admin::unavailable();
			echo '</div>';
			return;
		}
		echo '<p class="epay-review-feedback" role="status" aria-live="polite" tabindex="-1"></p>';
		foreach ( $cases as $key => $review_case ) {
			$item  = $review_case['item'];
			$shown = '' !== $shown_reference && $shown_reference === $item['reference'];
			echo '<div class="epay-review-row" data-review-key="' . esc_attr( $key ) . '">';
			if ( ! $shown && '' !== $item['reference'] ) {
				echo '<strong>' . esc_html( $item['reference'] ) . '</strong>';
			}
			if ( ! $shown || ! $explained || 'unresolved' !== $item['type'] ) {
				echo '<p>' . esc_html( Epay_Paycenter_Review_Admin::reason( $item['type'] ) ) . '</p>';
			}
			echo '<p class="description">' . esc_html__( 'Mark reviewed after checking. This only removes the case from ePay reviews; it does not change the payment or order.', 'resilient-gateway-for-epay-paycenter' ) . '</p>';
			Epay_Paycenter_Review_Admin::review_action( $key, $review_case, false );
			echo '</div>';
		}
		echo '<p class="epay-review-empty" hidden>' . esc_html__( 'No unreviewed payment exceptions.', 'resilient-gateway-for-epay-paycenter' ) . '</p></div>';
	}
}
