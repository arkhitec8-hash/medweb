/**
 * Calm, high-contrast palette. Every text colour here is at least 7:1 on `surface` and
 * `background` except `muted` (at least 4.5:1 for 16 pt+ text). Colour never carries meaning on
 * its own: every status also has a word.
 */
export const colors = {
  background: '#F4F5F2',
  surface: '#FFFFFF',
  text: '#16191D',
  muted: '#454D57',
  border: '#B8BFC8',
  primary: '#1B4F8F',
  primaryText: '#FFFFFF',
  primarySoft: '#E3ECF7',
  attention: '#7A2E0E',
  attentionSoft: '#FCEFE6',
  ok: '#1C5C34',
  okSoft: '#E6F2EA',
  demo: '#5B3A8C',
  demoSoft: '#EFE8F8',
  focus: '#E0A100',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

/** Base sizes; the system font-size setting scales them (allowFontScaling is left on). */
export const type = {
  title: 28,
  heading: 22,
  body: 18,
  small: 16,
} as const;

/** Minimum touch target (points). Guidelines say 44; buttons use 52 for unsteady hands. */
export const TOUCH = 48;
export const BUTTON_HEIGHT = 52;

export const radius = { sm: 8, md: 12, lg: 16 } as const;

/** Content column width on wide screens (web, tablets). */
export const MAX_WIDTH = 720;
