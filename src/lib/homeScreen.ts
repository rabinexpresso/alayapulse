/**
 * Opened from an iPhone / iPad Home Screen icon as an app of its own, rather
 * than in Safari. Google sign-in can't finish there (the sign-in window can't
 * hand back to the app), and it has its own storage, separate from Safari's.
 */
export const isIosHomeScreenApp = (): boolean =>
  typeof navigator !== 'undefined' && (navigator as Navigator & { standalone?: boolean }).standalone === true

/** Opens this page in Safari from a Home Screen app (iOS 17 and later). */
export const safariLink = (path = '/decks'): string => `x-safari-${window.location.origin}${path}`

export const HOME_SCREEN_SIGN_IN =
  'Google sign-in doesn’t work in the Home Screen version of Alaya Pulse on iPhone. Open alaya-pulse.web.app in Safari instead.'
