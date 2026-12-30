import { createContext } from 'react'

/** The stage a phone draws the big screen on (see components/PhoneShow). */
export const STAGE_W = 1280
export const STAGE_H = 720

/** Set inside a phone's stage: how much it's shrunk, and its height. Null elsewhere
 *  (laptops and big screens), where the show fills the real screen. */
export const PhoneStageCtx = createContext<{ scale: number; h: number } | null>(null)
