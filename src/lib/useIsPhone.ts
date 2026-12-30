import { useEffect, useState } from 'react'

/** Phone-sized screens: narrow (held upright), or short with a touch screen
 *  (a phone held sideways). Tablets and laptops don't match. */
export const PHONE_QUERY = '(max-width: 767px), (max-height: 500px) and (pointer: coarse)'

/** True on a phone-sized screen; follows the phone being turned. */
export function useIsPhone(): boolean {
  const [isPhone, setIsPhone] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches,
  )
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY)
    const update = () => setIsPhone(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  return isPhone
}
