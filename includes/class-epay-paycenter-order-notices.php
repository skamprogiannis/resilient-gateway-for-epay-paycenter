<?php
/**
 * Session-independent customer notices for payment results.
 *
 * @package EpayPaycenter
 *
 * Added by the fork contributors on 2026-09-06; modified on 2026-09-07.
 * See NOTICE.md for attribution.
 */

defined( 'ABSPATH' ) || exit;

/**
 * Queues and drains notices across the bank callback redirect chain.
 */
final class Epay_Paycenter_Order_Notices {

	/** Older orders are cancelled without contacting the customer. */
	const CANCELLATION_EMAIL_MAX_AGE = 7 * DAY_IN_SECONDS;

	/** Stable transient-key prefix used by existing queued notices. */
	const TRANSIENT_PREFIX = 'epay_paycenter_notice_';

	/**
	 * Keep a cancelled order out of the non-payable order-pay endpoint.
	 *
	 * @param WC_Order $order Authenticated cancellation's order.
	 */
	public static function checkout_return_url( WC_Order $order ): string {
		return add_query_arg(
			array(
				'epay_return' => $order->get_id(),
				'key'         => $order->get_order_key(),
			),
			Epay_Paycenter_Order_Language::in( $order, 'wc_get_checkout_url' )
		);
	}

	/**
	 * Send WooCommerce's cancelled-order email after an automatic cancellation.
	 *
	 * WooCommerce sends it for processing and on-hold orders only, which leaves
	 * out customers who never returned from Paycenter. Its own setting still
	 * decides whether the email is sent.
	 *
	 * @param WC_Order $order Pending order cancelled because its payment timed out.
	 */
	public static function email_unpaid_cancellation( WC_Order $order ): void {
		try {
			$created = $order->get_date_created();
			$emails  = WC()->mailer()->get_emails();
			$email   = $emails['WC_Email_Customer_Cancelled_Order'] ?? null;
			if ( ! $email instanceof WC_Email_Customer_Cancelled_Order || ! $email->is_enabled()
				|| ! $order->has_status( 'cancelled' ) || '' === $order->get_billing_email() || ! $created
				|| time() - $created->getTimestamp() > self::CANCELLATION_EMAIL_MAX_AGE ) {
				return;
			}
			// A customer who has already paid on another order needs no warning.
			$paid = wc_get_orders(
				array(
					'billing_email' => $order->get_billing_email(),
					'status'        => wc_get_is_paid_statuses(),
					'date_created'  => '>=' . $created->getTimestamp(),
					'limit'         => 1,
					'return'        => 'ids',
				)
			);
			if ( ! $paid ) {
				$email->trigger( $order->get_id(), $order );
			}
		} catch ( Throwable $error ) {
			// The cancellation is already saved; a mail failure must not undo or repeat it.
			Epay_Paycenter_Logger::error( 'Could not send the cancelled-order email.', array( 'order_id' => $order->get_id() ) );
		}
	}

	/**
	 * Return an unauthenticated failure without exposing its order or key.
	 *
	 * The flag selects fixed guidance only, so a forged link reveals nothing.
	 *
	 * @param WC_Order $order Order whose language the customer used.
	 */
	public static function unconfirmed_return_url( WC_Order $order ): string {
		return add_query_arg( 'epay_unconfirmed', '1', Epay_Paycenter_Order_Language::in( $order, 'wc_get_checkout_url' ) );
	}

	/** Explain an unconfirmed payment on the page the customer returns to. */
	private static function unconfirmed_return(): void {
		$message = __( 'We have not received confirmation of your payment, and your order is not complete. If you see a charge, contact us before paying again.', 'resilient-gateway-for-epay-paycenter' );
		if ( ! wc_has_notice( $message, 'error' ) ) {
			wc_add_notice( $message, 'error' );
		}
		self::redirect_to_checkout();
	}

	/** Transfer the notice to the returning browser before checkout/cart redirects. */
	public static function checkout_return(): void {
		// The flag carries no authority; it only selects a fixed message.
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		if ( isset( $_GET['epay_unconfirmed'] ) && '1' === $_GET['epay_unconfirmed'] && is_checkout() ) {
			self::unconfirmed_return();
		}
		// This read-only return is authorised by the order key, not a logged-in nonce.
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$order_id = isset( $_GET['epay_return'] ) && is_scalar( $_GET['epay_return'] ) ? absint( $_GET['epay_return'] ) : 0;
		if ( ! $order_id || ! self::has_order_key( $order_id ) ) {
			return;
		}
		Epay_Paycenter_Diagnostics::record( 'checkout_return_requested', $order_id );
		self::drain_payment_notice( $order_id );
		self::redirect_to_checkout();
	}

	/** Keep the notice through the redirect, then drop the return arguments. */
	private static function redirect_to_checkout(): void {
		// A lost bank-return session gets only this notice, never another cart's data.
		$session = WC()->session;
		if ( $session instanceof WC_Session_Handler ) {
			$session->set_customer_session_cookie( true );
		}
		wp_safe_redirect( wc_get_checkout_url() );
		exit;
	}

	/**
	 * Require the same bearer key carried by WooCommerce payment links.
	 *
	 * @param int $order_id Order id.
	 */
	private static function has_order_key( int $order_id ): bool {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$key   = isset( $_GET['key'] ) && is_string( $_GET['key'] ) ? sanitize_text_field( wp_unslash( $_GET['key'] ) ) : '';
		$order = wc_get_order( $order_id );
		return $order instanceof WC_Order && EPAY_PAYCENTER_GATEWAY_ID === $order->get_payment_method()
			&& '' !== $key && hash_equals( $order->get_order_key(), $key );
	}

	/**
	 * Queue a notice for the order's payment or thank-you page.
	 *
	 * @param int    $order_id Order id.
	 * @param string $message  Notice body, already translated.
	 * @param string $type     WooCommerce notice type.
	 * @return void
	 */
	public static function queue( $order_id, $message, $type = 'error' ) {
		$order_id = absint( $order_id );
		$message  = (string) $message;
		if ( ! $order_id || '' === $message ) {
			return;
		}

		if ( ! in_array( $type, array( 'error', 'notice', 'success' ), true ) ) {
			$type = 'error';
		}

		set_transient(
			self::TRANSIENT_PREFIX . $order_id,
			array(
				'message' => $message,
				'type'    => $type,
			),
			15 * MINUTE_IN_SECONDS
		);
	}

	/**
	 * Drain a queued notice into the pay-for-order page's notice stack.
	 *
	 * An identical session notice is not added twice, but the transient is
	 * consumed in either case.
	 *
	 * @return void
	 */
	public static function render_payment_page() {
		global $wp;

		$order_id = isset( $wp->query_vars['order-pay'] ) ? absint( $wp->query_vars['order-pay'] ) : 0;
		if ( ! $order_id || ! self::has_order_key( $order_id ) ) {
			return;
		}
		Epay_Paycenter_Diagnostics::record( 'payment_page_requested', $order_id );
		self::drain_payment_notice( $order_id );
	}

	/**
	 * Consume one queued notice after verifying the destination order key.
	 *
	 * @param int $order_id Order id.
	 */
	private static function drain_payment_notice( int $order_id ): void {
		$key     = self::TRANSIENT_PREFIX . $order_id;
		$pending = get_transient( $key );
		if ( ! is_array( $pending ) || ! isset( $pending['message'] ) || ! is_string( $pending['message'] ) || '' === $pending['message'] ) {
			return;
		}

		$message         = (string) $pending['message'];
		$type            = isset( $pending['type'] ) && in_array( $pending['type'], array( 'error', 'notice', 'success' ), true ) ? $pending['type'] : 'error';
		$already_present = function_exists( 'wc_has_notice' ) && wc_has_notice( $message, $type );
		if ( ! $already_present && function_exists( 'wc_add_notice' ) ) {
			wc_add_notice( $message, $type );
		}

		delete_transient( $key );
	}

	/**
	 * Print a queued notice on an already-paid order's thank-you page.
	 *
	 * @param int $order_id Order id supplied by WooCommerce.
	 * @return void
	 */
	public static function render_thankyou_page( $order_id ) {
		$order_id = absint( $order_id );
		if ( ! $order_id || ! self::has_order_key( $order_id ) ) {
			return;
		}
		Epay_Paycenter_Diagnostics::record( 'thankyou_requested', $order_id );

		$key     = self::TRANSIENT_PREFIX . $order_id;
		$pending = get_transient( $key );
		if ( ! is_array( $pending ) || ! isset( $pending['message'] ) || ! is_string( $pending['message'] ) || '' === $pending['message'] ) {
			return;
		}

		delete_transient( $key );
		if ( function_exists( 'wc_print_notice' ) ) {
			$type = isset( $pending['type'] ) && in_array( $pending['type'], array( 'error', 'notice', 'success' ), true ) ? $pending['type'] : 'notice';
			wc_print_notice( (string) $pending['message'], $type );
		}
	}
}
