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
			echo '<p>' . esc_html__( 'This order has no ePay payment attempts.', 'resilient-gateway-for-epay-paycenter' ) . '</p>';
			self::reviews( self::open_cases( self::cases( $order ) ) );
			echo '</div>';
			return;
		}
		$all    = self::cases( $order );
		$cases  = self::open_cases( $all );
		$latest = array_shift( $attempts );
		$shown  = self::attempt( $latest, $order, self::has_payment_exception( $cases, $latest['reference'] ), $all );
		self::reviews( $cases, $attempts ? '' : $latest['reference'], 'warning' === $shown );
		if ( $attempts ) {
			// Do not hide the paid attempt behind a newer one without a result.
			$paid_earlier = ! $latest['settled'] && in_array( true, array_column( $attempts, 'settled' ), true );
			echo '<details' . ( $paid_earlier ? ' open' : '' ) . '><summary>' . esc_html__( 'Earlier attempts', 'resilient-gateway-for-epay-paycenter' ) . ' (' . count( $attempts ) . ')</summary>';
			foreach ( $attempts as $attempt ) {
				self::attempt( $attempt, $order, self::has_payment_exception( $cases, $attempt['reference'] ), $all );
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
	 * @param array    $cases Every stored case for this order.
	 * @phpstan-param OrderEvidence $attempt
	 * @phpstan-param array<string,ReviewCase>|null $cases
	 * @return string Notice type shown.
	 */
	private static function attempt( array $attempt, WC_Order $order, bool $needs_review, ?array $cases ): string {
		$unknown = __( 'Not recorded', 'resilient-gateway-for-epay-paycenter' );
		$outcome = self::outcome( $attempt, $order, $needs_review );
		$checked = '';
		// A missing result stays missing, but staff need not repeat a finished check.
		if ( 'warning' === $outcome['type'] && ! $attempt['settled'] && 'unresolved' === $attempt['recovery_state'] ) {
			$case_key = self::missing_result_case( $cases, $attempt['reference'] );
			$done     = __( 'Staff marked this payment as checked. The result is not saved here. If you are not sure, look in AdminTool before you change the order.', 'resilient-gateway-for-epay-paycenter' );
			if ( null !== $cases && '' !== $case_key ) {
				if ( 'reviewed' === $cases[ $case_key ]['group'] ) {
					$outcome['type']   = 'info';
					$outcome['detail'] = $done;
				} else {
					$checked = ' data-review-key="' . esc_attr( $case_key ) . '" data-checked="' . esc_attr( $done ) . '"';
				}
			}
		}
		// phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Both attribute values are escaped above.
		echo '<div class="epay-attempt"><div class="notice notice-' . esc_attr( $outcome['type'] ) . ' inline epay-outcome"' . $checked . '><p><strong>' . esc_html( $outcome['title'] ) . '</strong></p><p>' . esc_html( $outcome['detail'] ) . '</p></div>';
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
			__( 'Amount', 'resilient-gateway-for-epay-paycenter' ) => '' !== $attempt['amount'] ? $attempt['amount'] . ' ' . $currency : '',
			__( 'Payment method', 'resilient-gateway-for-epay-paycenter' ) => 'iris' === $attempt['method'] ? 'IRIS' : ( 'card' === $attempt['method'] ? __( 'Card', 'resilient-gateway-for-epay-paycenter' ) : '' ),
			__( 'Confirmed ePay result', 'resilient-gateway-for-epay-paycenter' ) => $attempt['bank_status'] . ( '' !== $attempt['response_code'] ? ' / ' . $attempt['response_code'] : '' ),
			__( 'Automatic checks', 'resilient-gateway-for-epay-paycenter' ) => self::checks_text( $attempt ),
		);
		if ( null !== $attempt['unverified'] ) {
			$fields[ __( 'Unconfirmed ePay message', 'resilient-gateway-for-epay-paycenter' ) ] = self::unverified_text( $attempt['unverified'] );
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
				'detail' => __( 'ePay confirmed this payment, but the order was not updated. Check the order status and the ePay log.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		if ( $attempt['settled'] || 'paid' === $state ) {
			return array(
				'type'   => $needs_review ? 'warning' : 'success',
				'title'  => $needs_review ? __( 'Payment confirmed, but needs checking', 'resilient-gateway-for-epay-paycenter' ) : __( 'Payment confirmed', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => $attempt['settled'] ? __( 'This is the payment recorded for this order.', 'resilient-gateway-for-epay-paycenter' ) : __( 'ePay confirmed this payment.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		// A signed decline can arrive after the attempt row expired or was pruned.
		// Code 09 may still settle, so it is never treated as final here.
		$signed_decline = $undecided && 'Failure' === $attempt['bank_status'] && ! in_array( $attempt['response_code'], array( '', '9', '09' ), true );
		if ( 'declined' === $state || $signed_decline ) {
			return array(
				'type'   => 'error',
				'title'  => __( 'Payment declined', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'ePay confirmed that this payment was declined.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		if ( 'local_paid' === $state || $order->is_paid() ) {
			return array(
				'type'   => 'info',
				'title'  => __( 'Order marked as paid', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'The shop has no confirmation from ePay for this attempt.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		$check = __( 'Check AdminTool before treating the order as paid or unpaid.', 'resilient-gateway-for-epay-paycenter' );
		if ( 'query_error' === $state ) {
			return array(
				'type'   => 'warning',
				'title'  => __( 'The check did not work', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'The last automatic check did not get a clear answer.', 'resilient-gateway-for-epay-paycenter' ) . ' ' . $check,
			);
		}
		$ended = 'unresolved' === $state ? __( 'Automatic checks have ended without a final result.', 'resilient-gateway-for-epay-paycenter' ) . ' ' : '';
		if ( null !== $attempt['unverified'] && '' === $attempt['bank_status'] ) {
			$failure = 'Failure' === $attempt['unverified']['status_flag'] || ! in_array( $attempt['unverified']['result_code'], array( '', '0' ), true );
			return array(
				'type'   => 'warning',
				'title'  => $failure ? __( 'Payment not confirmed: failure reported', 'resilient-gateway-for-epay-paycenter' ) : __( 'Payment not confirmed: message could not be verified', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'The customer came back with a message, but we cannot be sure it is from ePay. It does not prove what happened.', 'resilient-gateway-for-epay-paycenter' ) . ' ' . $ended . $check,
			);
		}
		if ( '' === $ended && '' !== $attempt['next_check'] ) {
			return array(
				'type'   => 'info',
				'title'  => __( 'Waiting for the bank', 'resilient-gateway-for-epay-paycenter' ),
				'detail' => __( 'ePay has not given a final result yet. Automatic checks are continuing.', 'resilient-gateway-for-epay-paycenter' ),
			);
		}
		return array(
			'type'   => 'warning',
			'title'  => __( 'Payment not confirmed', 'resilient-gateway-for-epay-paycenter' ),
			'detail' => ( '' !== $ended ? $ended : __( 'No automatic check is planned.', 'resilient-gateway-for-epay-paycenter' ) . ' ' ) . $check,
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
	 * Read this order's cases, or null when they cannot be read.
	 *
	 * @param WC_Order $order Only this order's cases belong in its editor.
	 * @return array<string,ReviewCase>|null
	 */
	private static function cases( WC_Order $order ): ?array {
		try {
			return Epay_Paycenter_Review::cases( $order->get_id() );
		} catch ( RuntimeException $error ) {
			return null;
		}
	}

	/**
	 * Find the case for an attempt whose checks ended without a result.
	 *
	 * @param array<string,ReviewCase>|null $cases Every stored case for this order.
	 * @param string                        $reference Attempt reference.
	 * @return string Case key, or an empty string.
	 */
	private static function missing_result_case( ?array $cases, string $reference ): string {
		foreach ( $cases ?? array() as $key => $review_case ) {
			if ( 'unresolved' === $review_case['item']['type'] && $reference === $review_case['item']['reference'] ) {
				return $key;
			}
		}
		return '';
	}

	/**
	 * Keep the cases that staff still have to check.
	 *
	 * @param array<string,ReviewCase>|null $cases Every stored case for this order.
	 * @return array<string,ReviewCase>|null
	 */
	private static function open_cases( ?array $cases ): ?array {
		if ( null === $cases ) {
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
		echo '<div class="epay-order-reviews" data-done="' . esc_attr__( 'Done. There is nothing left to check on this order.', 'resilient-gateway-for-epay-paycenter' ) . '"><h3>' . esc_html__( 'Payment check', 'resilient-gateway-for-epay-paycenter' ) . '</h3>';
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
			echo '<p class="description">' . esc_html__( 'After checking this payment, click Mark as checked. This removes it from the ePay checks list. It does not change the payment or the order.', 'resilient-gateway-for-epay-paycenter' ) . '</p>';
			Epay_Paycenter_Review_Admin::review_action( $key, $review_case, false );
			echo '</div>';
		}
		echo '</div>';
	}
}
