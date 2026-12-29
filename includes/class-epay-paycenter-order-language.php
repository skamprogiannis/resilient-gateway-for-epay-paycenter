<?php
/**
 * Return customers to the shop in the language they ordered in.
 *
 * @package EpayPaycenter
 */

defined( 'ABSPATH' ) || exit;

/**
 * Paycenter returns every customer to one address, which carries no language.
 * TranslatePress stores the language on the order; other shops are unaffected.
 * Before 3.4.5 it changes addresses but leaves loaded messages untranslated.
 */
final class Epay_Paycenter_Order_Language {

	/**
	 * Build a customer message or address in the order's language.
	 *
	 * Keep order notes and state changes outside: staff use the shop's language.
	 *
	 * @param WC_Order          $order Order that the return belongs to.
	 * @param callable():string $build Builds the customer text or address.
	 * @return string
	 */
	public static function in( WC_Order $order, callable $build ): string {
		$language = $order->get_meta( 'trp_language' );
		if ( ! is_string( $language ) || '' === $language
			|| ! function_exists( 'trp_switch_language' ) || ! function_exists( 'trp_restore_language' ) ) {
			return $build();
		}
		trp_switch_language( $language );
		try {
			return $build();
		} finally {
			trp_restore_language();
		}
	}
}
