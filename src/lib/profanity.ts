/* Profanity guard — blocks inappropriate words from appearing in the cloud.
   Checked per word (split on whitespace) so phrases are also caught. */
const BLOCKED_WORDS = new Set([
  // F-word family
  'fuck','fucking','fucked','fucker','fucks','motherfuck','motherfucker','motherfucking',
  // S-word family
  'shit','shitting','shits','bullshit',
  // B-word
  'bitch','bitches','bitching',
  // Body parts / sexual
  'ass','asshole','arsehole','arse',
  'anal','anus',
  'dick','dickhead','dicks',
  'cock','cocks','cocksucker',
  'cunt','cunts',
  'penis','penises','vagina','vulva',
  'pussy','pussies',
  'boob','boobs','tit','tits','titties',
  'balls','ballsack','nutsack','testicle','testicles',
  'nipple','nipples',
  'sex','sexy','sexual','rape','raping','rapist','molest','molestation',
  'porn','porno','pornography','masturbate','masturbation','jizz','cum','cumshot',
  'whore','slut','hoe','hooker','prostitute',
  'dildo','vibrator',
  // Slurs
  'nigger','nigga','faggot','fag','dyke','chink','spic','kike','retard','retarded',
  // Other profanity
  'bastard','piss','prick','wanker','wank','tosser','twat','pedo','pedophile',
])
export function containsProfanity(text: string): boolean {
  return text.toLowerCase().split(/\s+/).some(w => BLOCKED_WORDS.has(w.replace(/[^a-z]/g, '')))
}
