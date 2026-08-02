/**
 * One answer to "should this move?", asked once and shared.
 *
 * `prefers-reduced-motion` is not a preference about polish — for some people continuous
 * motion causes nausea or migraine, and a slowly rotating particle field is close to a
 * worst case. Where the design says "reduce ignition to a fade", it means the information
 * must still arrive; only the travel goes away.
 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
