/**
 * SAVI speech helpers.
 *
 * SAVI uses the browser's default speech-synthesis voice — there is no voice
 * catalogue, gender inference, preview or persisted voice selection anymore.
 * The only shared helper left is the light caption cleanup for recognised
 * speech.
 */

/**
 * Light cosmetic cleanup of a recognised transcript for SAVI's live caption.
 *
 * Only spoken currency is reformatted ("100 rupees" → "₹100"). The recognised
 * words themselves are kept verbatim, so a mis-hearing (e.g. "Singer" for
 * "Zinger") stays immediately visible to the user — that visibility is the whole
 * point of the caption.
 */
export function formatHeardCaption(transcript: string): string {
  return transcript
    .replace(/\b(?:rs\.?|inr)\s*(\d[\d,]*)/gi, '₹$1')
    .replace(
      /\b(\d[\d,]*)\s*(?:rupees|rupee|rupaye|rupaya|rupaiya|रुपये|रुपए|रुपया)\b/gi,
      '₹$1',
    )
    .replace(/\s+/g, ' ')
    .trim();
}
