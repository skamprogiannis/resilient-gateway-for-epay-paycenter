<?php
/**
 * Non-secret payment evidence for read-only order administration.
 *
 * @package EpayPaycenter
 */

defined( 'ABSPATH' ) || exit;

/**
 * Binds transaction identifiers to their attempt and source before linking out.
 *
 * @phpstan-type OrderEvidence array{reference:string, issued_at:string, amount:string, currency_code:int, bank_status:string, response_code:string, method:string, last_checked:string, recovery_state:string, checks:int|null, next_check:string, detail_url:string, search_url:string, settled:bool, unverified:UnverifiedEvidence|null}
 * @phpstan-type CallbackEvidence array{bank_status:string, response_code:string, method:string, transaction_id:string}
 * @phpstan-type UnverifiedEvidence array{result_code:string, result_description:string, response_code:string, response_description:string, status_flag:string, auth_status:string}
 */
final class Epay_Paycenter_Order_Evidence {

	private const CALLBACK_META_PREFIX = '_epay_callback_evidence_';

	/** Unsigned claims never share a key with authenticated evidence. */
	private const UNVERIFIED_META_PREFIX = '_epay_unverified_callback_';

	/** Callback fields kept from an unsigned failure, by stored name. */
	private const UNVERIFIED_FIELDS = array(
		'result_code'          => 'ResultCode',
		'result_description'   => 'ResultDescription',
		'response_code'        => 'ResponseCode',
		'response_description' => 'ResponseDescription',
		'status_flag'          => 'StatusFlag',
		'auth_status'          => 'AuthStatus',
	);

	/**
	 * Keep the first unsigned reason given for an attempt.
	 *
	 * Anyone holding an open reference can send these values. They are display
	 * only and must never decide payment, order state or a transaction link.
	 * Later claims are ignored: under HPOS each metadata write saves the order,
	 * and repeated writes would postpone WooCommerce's unpaid-order timer.
	 *
	 * @param WC_Order             $order Order owning the open reference.
	 * @param string               $reference Matched open reference.
	 * @param array<string,string> $params Raw callback fields.
	 * @return UnverifiedEvidence|null Bounded values, or null if nothing was stored.
	 */
	public static function record_unverified( WC_Order $order, string $reference, array $params ): ?array {
		if ( null !== self::unverified( $order, $reference ) ) {
			return null;
		}
		$claims = array();
		foreach ( self::UNVERIFIED_FIELDS as $name => $field ) {
			$value           = Epay_Paycenter_Logger::redact( sanitize_text_field( $params[ $field ] ?? '' ) );
			$claims[ $name ] = wp_html_excerpt( is_string( $value ) ? $value : '', 200 );
		}
		if ( '' === implode( '', $claims ) ) {
			return null;
		}
		$order->update_meta_data( self::UNVERIFIED_META_PREFIX . $reference, $claims );
		$order->save_meta_data();
		return $claims;
	}

	/**
	 * Read an unsigned failure's stated reason.
	 *
	 * @param WC_Order $order Current order.
	 * @param string   $reference Attempt reference.
	 * @return UnverifiedEvidence|null
	 */
	private static function unverified( WC_Order $order, string $reference ): ?array {
		$stored = $order->get_meta( self::UNVERIFIED_META_PREFIX . $reference, true );
		if ( ! is_array( $stored ) ) {
			return null;
		}
		$claims = array();
		foreach ( array_keys( self::UNVERIFIED_FIELDS ) as $name ) {
			$claims[ $name ] = isset( $stored[ $name ] ) && is_string( $stored[ $name ] ) ? $stored[ $name ] : '';
		}
		return $claims;
	}

	/**
	 * Bind display fields to one authenticated callback, not the latest receipt.
	 * The callback owner saves the order; this snapshot never decides payment.
	 *
	 * @param WC_Order $order Callback order.
	 * @param string   $reference Authenticated reference.
	 * @param array    $evidence Non-secret display fields; method and ID are unsigned.
	 * @phpstan-param CallbackEvidence $evidence
	 */
	public static function record_callback( WC_Order $order, string $reference, array $evidence ): void {
		$order->update_meta_data( self::CALLBACK_META_PREFIX . $reference, $evidence );
	}

	/**
	 * Preserve still-bound shared metadata before a receipt replaces its reference.
	 *
	 * @param WC_Order $order Receipt order.
	 * @return bool Whether the receipt can safely replace the shared reference.
	 */
	public static function preserve_legacy_callback( WC_Order $order ): bool {
		$reference = (string) $order->get_meta( '_epay_merchant_reference', true );
		if ( '' === $reference || '' === (string) $order->get_meta( '_epay_last_callback_at', true )
			|| null !== self::callback_evidence( $order, $reference, false ) ) {
			return true;
		}
		$order_id = $order->get_id();
		if ( ! Epay_Paycenter_Order_Lock::acquire( $order_id ) ) {
			return false;
		}
		try {
			$order = Epay_Paycenter_Order_Lock::read_order( $order_id );
			if ( ! $order instanceof WC_Order ) {
				return false;
			}
			$reference = (string) $order->get_meta( '_epay_merchant_reference', true );
			if ( '' === $reference || null !== self::callback_evidence( $order, $reference, false ) ) {
				return true;
			}
			global $wpdb;
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching
			$source = $wpdb->get_var( $wpdb->prepare( 'SELECT resolution_source FROM %i WHERE order_id = %d AND merchant_reference = %s', $wpdb->prefix . 'epay_paycenter_tickets', $order_id, $reference ) );
			if ( '' !== $wpdb->last_error ) {
				return false;
			}
			$evidence = self::callback_evidence( $order, $reference, 'callback' === $source );
			if ( null !== $evidence ) {
				self::record_callback( $order, $reference, $evidence );
				$order->save_meta_data();
				// WooCommerce can silently fail a metadata insert; read the stored value.
				$order->read_meta_data( true );
				return self::callback_evidence( $order, $reference, false ) === $evidence;
			}
			return true;
		} finally {
			Epay_Paycenter_Order_Lock::release( $order_id );
		}
	}

	/**
	 * Read an independent snapshot or provably matching pre-upgrade metadata.
	 *
	 * @param WC_Order $order Current order.
	 * @param string   $reference Attempt reference.
	 * @param bool     $legacy_match Whether audit provenance binds old metadata.
	 * @return CallbackEvidence|null
	 */
	private static function callback_evidence( WC_Order $order, string $reference, bool $legacy_match ): ?array {
		$stored = $order->get_meta( self::CALLBACK_META_PREFIX . $reference, true );
		if ( is_array( $stored )
			&& isset( $stored['bank_status'], $stored['response_code'], $stored['method'], $stored['transaction_id'] )
			&& is_string( $stored['bank_status'] ) && is_string( $stored['response_code'] )
			&& is_string( $stored['method'] ) && is_string( $stored['transaction_id'] ) ) {
			return array(
				'bank_status'    => $stored['bank_status'],
				'response_code'  => $stored['response_code'],
				'method'         => $stored['method'],
				'transaction_id' => $stored['transaction_id'],
			);
		}
		if ( ! $legacy_match || '' === (string) $order->get_meta( '_epay_last_callback_at', true ) ) {
			return null;
		}
		return array(
			'bank_status'    => (string) $order->get_meta( '_epay_status_flag', true ),
			'response_code'  => (string) $order->get_meta( '_epay_response_code', true ),
			'method'         => (string) $order->get_meta( '_epay_payment_method', true ),
			'transaction_id' => (string) $order->get_meta( '_epay_transaction_id', true ),
		);
	}

	/**
	 * Query only displayable fields, never ticket or cancellation secrets.
	 *
	 * @param WC_Order $order Current order.
	 * @return list<OrderEvidence>
	 * @throws RuntimeException If the attempt history cannot be read.
	 */
	public static function for_order( WC_Order $order ): array {
		global $wpdb;
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching
		$rows = $wpdb->get_results( $wpdb->prepare( 'SELECT merchant_reference, created_at, amount, currency_code, follow_up_state, resolution_source, last_checked_at, next_check_at, follow_up_attempts, follow_up_result_code, follow_up_response_code, follow_up_status_flag, follow_up_transaction_id, follow_up_payment_method FROM %i WHERE order_id = %d ORDER BY id DESC', $wpdb->prefix . 'epay_paycenter_tickets', $order->get_id() ), ARRAY_A );
		if ( '' !== $wpdb->last_error || ! is_array( $rows ) ) {
			throw new RuntimeException( 'Could not read order payment evidence.' );
		}
		$meta_reference = (string) $order->get_meta( '_epay_merchant_reference', true );
		$settled        = (string) $order->get_meta( '_epay_follow_up_settled_reference', true );
		$references     = array_column( $rows, 'merchant_reference' );
		// Metadata-only installations have no auditable issue date or attempt amount.
		if ( '' !== $meta_reference && ! in_array( $meta_reference, $references, true ) ) {
			$rows[] = array( 'merchant_reference' => $meta_reference );
		}
		$result = array();
		foreach ( $rows as $row ) {
			$reference = (string) $row['merchant_reference'];
			$matches   = '' !== $meta_reference && hash_equals( $meta_reference, $reference );
			$callback  = self::callback_evidence( $order, $reference, $matches && 'callback' === ( $row['resolution_source'] ?? '' ) );
			$method    = (string) ( $row['follow_up_payment_method'] ?? '' );
			if ( '' === $method && null !== $callback ) {
				$method = $callback['method'];
			}
			$method         = in_array( strtolower( $method ), array( 'card', 'iris' ), true ) ? strtolower( $method ) : '';
			$bank_status    = (string) ( $row['follow_up_status_flag'] ?? '' );
			$response_code  = (string) ( $row['follow_up_response_code'] ?? '' );
			$transaction_id = '';
			$has_follow_up  = '0' === (string) ( $row['follow_up_result_code'] ?? '' ) && '' !== $bank_status;
			if ( $has_follow_up ) {
				// FOLLOW_UP carries the AdminTool ID, unlike the long IRIS callback ID.
				$transaction_id = (string) ( $row['follow_up_transaction_id'] ?? '' );
			} elseif ( null !== $callback ) {
				$bank_status   = $callback['bank_status'];
				$response_code = $callback['response_code'];
				if ( 'card' === $method ) {
					$transaction_id = $callback['transaction_id'];
				}
			}
			if ( null !== $callback && 'callback' === ( $row['resolution_source'] ?? '' ) ) {
				// The resolving callback supersedes a prior lookup's provisional status.
				// Keep its compatible FOLLOW_UP transaction ID for the AdminTool link.
				$bank_status   = $callback['bank_status'];
				$response_code = $callback['response_code'];
			}
			$detail_url = '';
			if ( 1 === preg_match( '/^[0-9]+$/D', $transaction_id ) ) {
				if ( 'iris' === $method && $has_follow_up ) {
					$detail_url = 'https://paycenter.piraeusbank.gr/AdminTool/IRISAdminToolDetails.aspx?id=8&mid=&ias=1&tid=' . rawurlencode( $transaction_id ) . '&aa=1';
				} elseif ( 'card' === $method && 'Success' === $bank_status && in_array( $response_code, array( '0', '00', '8', '08', '10', '16' ), true ) ) {
					// Only the approved card detail route has been verified independently of a search.
					$detail_url = 'https://paycenter.piraeusbank.gr/AdminTool/AdminToolDetails.aspx?id=2&mid=-1&ias=1&tid=' . rawurlencode( $transaction_id ) . '&aa=1';
				}
			}
			$search_url = 'https://paycenter.piraeusbank.gr/AdminTool/';
			if ( '' !== $method ) {
				$search_url .= ( 'iris' === $method ? 'IRISAdminTool.aspx' : 'AdminTool.aspx' ) . '?id=6';
			}
			$result[] = array(
				'reference'      => $reference,
				'issued_at'      => (string) ( $row['created_at'] ?? '' ),
				'amount'         => (string) ( $row['amount'] ?? '' ),
				'currency_code'  => (int) ( $row['currency_code'] ?? 0 ),
				'bank_status'    => $bank_status,
				'response_code'  => $response_code,
				'method'         => $method,
				'last_checked'   => (string) ( $row['last_checked_at'] ?? '' ),
				'recovery_state' => (string) ( $row['follow_up_state'] ?? '' ),
				'checks'         => isset( $row['follow_up_attempts'] ) ? (int) $row['follow_up_attempts'] : null,
				'next_check'     => Epay_Paycenter_Reconciliation::is_enabled() ? (string) ( $row['next_check_at'] ?? '' ) : '',
				'detail_url'     => $detail_url,
				'search_url'     => $search_url,
				'settled'        => '' !== $settled && hash_equals( $settled, $reference ),
				'unverified'     => self::unverified( $order, $reference ),
			);
		}
		return $result;
	}
}
