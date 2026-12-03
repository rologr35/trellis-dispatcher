/**
 * The words of an issue of trellis the dispatcher reads, per locale: copied from the `ISSUE` table
 * of trellis's `lib/locale.mjs`, since a Worker cannot import trellis. A change there is copied here.
 */

/** The locales trellis writes an issue in. */
export type Locale = 'en' | 'es';

/** The words of one locale. */
export interface Vocabulary {
  /** The label of the line that names what has to close before an issue's turn. */
  dependsOn: string;
  /** The label of the line of the Risks that names the gates of a plan. */
  gates: string;
  /** What a `Gates:` line writes when the plan names no gate. */
  noGates: RegExp;
  /** The word that opens the heading of a comment amending a plan. */
  amendment: string;
}

/** Every locale's words. */
export const VOCABULARY: Readonly<Record<Locale, Vocabulary>> = {
  en: {
    dependsOn: 'Depends on',
    gates: 'Gates',
    noGates: /^none\.?$/i,
    amendment: 'Amendment'
  },
  es: {
    dependsOn: 'Depende de',
    gates: 'Gates',
    noGates: /^(?:nada|ningun[oa])\.?$/i,
    amendment: 'Enmienda'
  }
};

/**
 * The words of a locale.
 * @param locale - The locale of `project.locale`
 * @returns Its words
 */
export function vocabulary(locale: Locale): Vocabulary {
  return VOCABULARY[locale];
}
