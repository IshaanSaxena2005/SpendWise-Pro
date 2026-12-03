import { useMemo, useState } from 'react';
import { Check, Loader2, Play, RotateCcw, Volume2 } from 'lucide-react';
import { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis';
import {
  voiceSupportsLanguage,
  type SaviPreviewLanguage,
  type SaviVoiceOption,
  type VoiceGender,
} from '../../lib/saviVoice';

/**
 * SAVI → Voice settings.
 *
 * Lists every voice the browser actually reports (nothing is invented), lets the
 * user preview each one against the same sample sentence, and saves the chosen
 * voice as SAVI's default. The selection lives in the shared `saviVoice` store,
 * so the always-mounted assistant starts using it immediately and it survives a
 * refresh or a new login on the same browser.
 */

const PREVIEW_LANGUAGES: Array<{ value: SaviPreviewLanguage; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'हिन्दी' },
  { value: 'hinglish', label: 'Hinglish' },
];

const GENDER_LABEL: Record<VoiceGender, string> = {
  female: 'Female',
  male: 'Male',
  unknown: 'Unspecified',
};

const GENDER_ORDER: VoiceGender[] = ['female', 'male', 'unknown'];

interface VoiceRowProps {
  voice: SaviVoiceOption;
  isSelected: boolean;
  previewLanguage: SaviPreviewLanguage;
  onSelect: (voiceURI: string) => void;
  onPreview: (voiceURI: string, language: SaviPreviewLanguage) => void;
}

function VoiceRow({ voice, isSelected, previewLanguage, onSelect, onPreview }: VoiceRowProps) {
  const canPreview = voiceSupportsLanguage(voice.lang, previewLanguage);

  return (
    <div
      className={`flex items-center gap-3 rounded-xl border p-3 transition-colors ${
        isSelected
          ? 'border-violet-300 bg-violet-50/70 ring-1 ring-violet-200'
          : 'border-black/10 bg-white hover:border-violet-200 hover:bg-violet-50/40'
      }`}
    >
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-black">{voice.name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-black/60">
            {voice.lang}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              voice.gender === 'female'
                ? 'bg-pink-50 text-pink-600'
                : voice.gender === 'male'
                  ? 'bg-sky-50 text-sky-600'
                  : 'bg-black/5 text-black/45'
            }`}
          >
            {GENDER_LABEL[voice.gender]}
          </span>
          <span className="rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-semibold text-black/50">
            {voice.localService ? 'On device' : 'Network'}
          </span>
          {voice.isDefault && (
            <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-semibold text-violet-700">
              System default
            </span>
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={() => onPreview(voice.voiceURI, previewLanguage)}
        disabled={!canPreview}
        title={canPreview ? 'Play preview' : 'This voice cannot speak the selected preview language'}
        aria-label={`Play preview of ${voice.name}`}
        className="flex items-center gap-1.5 rounded-full bg-[#F5F5F5] px-3 py-1.5 text-xs font-semibold text-black/70 transition-colors hover:bg-violet-100 hover:text-violet-700 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-[#F5F5F5] disabled:hover:text-black/70"
      >
        <Play className="h-3.5 w-3.5" />
        Preview
      </button>

      <button
        type="button"
        onClick={() => onSelect(voice.voiceURI)}
        aria-pressed={isSelected}
        aria-label={isSelected ? `${voice.name} is SAVI's voice` : `Use ${voice.name} for SAVI`}
        className={`flex w-20 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
          isSelected
            ? 'bg-black text-white hover:bg-gray-800'
            : 'bg-white text-black/70 ring-1 ring-black/10 hover:bg-black hover:text-white'
        }`}
      >
        {isSelected ? (
          <>
            <Check className="h-3.5 w-3.5" /> Used
          </>
        ) : (
          'Use'
        )}
      </button>
    </div>
  );
}

export function VoiceSettings() {
  const { supported, voices, voicesReady, selectedVoiceURI, selectVoice, previewVoice, speaking } =
    useSpeechSynthesis();
  const [previewLanguage, setPreviewLanguage] = useState<SaviPreviewLanguage>('en');

  const groups = useMemo(
    () =>
      GENDER_ORDER.map((gender) => ({
        gender,
        items: voices.filter((voice) => voice.gender === gender),
      })).filter((group) => group.items.length > 0),
    [voices],
  );

  const selectedVoice = voices.find((voice) => voice.voiceURI === selectedVoiceURI);

  return (
    <div className="bg-white rounded-2xl border border-black/5 shadow-sm p-6 md:p-8">
      <h2 className="text-lg font-bold text-black mb-1">SAVI Voice</h2>
      <p className="text-sm text-black/50 mb-6">
        Preview the voices installed on this device and pick the one SAVI should use. Your choice is
        saved to this browser.
      </p>

      {/* Preview language */}
      <div className="flex flex-wrap items-center gap-3 mb-5">
        <span className="text-xs font-bold text-black/40 uppercase tracking-widest">Preview in</span>
        <div
          className="flex rounded-full bg-[#F5F5F5] border border-black/10 p-1"
          role="group"
          aria-label="Preview language"
        >
          {PREVIEW_LANGUAGES.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setPreviewLanguage(option.value)}
              aria-pressed={previewLanguage === option.value}
              className={`px-3 py-1 text-xs font-semibold rounded-full transition-colors ${
                previewLanguage === option.value
                  ? 'bg-black text-white shadow-sm'
                  : 'text-black/55 hover:text-black'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        {speaking && (
          <span className="flex items-center gap-1.5 text-xs font-medium text-violet-600">
            <Volume2 className="h-3.5 w-3.5" /> Playing…
          </span>
        )}
      </div>

      {/* Current selection */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-black/10 bg-[#FAFAFA] p-3">
        <div className="min-w-0">
          <p className="text-[10px] font-bold text-black/40 uppercase tracking-widest">Current voice</p>
          <p className="truncate text-sm font-semibold text-black">
            {selectedVoice ? selectedVoice.name : 'Automatic (browser default)'}
          </p>
          {selectedVoice && <p className="text-xs text-black/45">{selectedVoice.lang}</p>}
        </div>
        {selectedVoiceURI && (
          <button
            type="button"
            onClick={() => selectVoice('')}
            className="flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-black/70 ring-1 ring-black/10 transition-colors hover:bg-black/5"
          >
            <RotateCcw className="h-3.5 w-3.5" /> Use automatic
          </button>
        )}
      </div>

      {/* Voice list states */}
      {!supported ? (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-xs font-medium text-amber-800 ring-1 ring-amber-200">
          Your browser doesn&apos;t expose any speech-synthesis voices, so SAVI can&apos;t speak on
          this device. Try Chrome, Edge or Safari.
        </p>
      ) : !voicesReady ? (
        <p className="flex items-center gap-2 rounded-xl bg-black/[0.03] px-4 py-3 text-xs font-medium text-black/50">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading voices from your browser…
        </p>
      ) : voices.length === 0 ? (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-xs font-medium text-amber-800 ring-1 ring-amber-200">
          No voices were reported by your browser yet. Reopen this page or install a voice in your
          system settings, then try again.
        </p>
      ) : (
        <div className="max-h-[26rem] space-y-5 overflow-y-auto pr-1">
          {groups.map((group) => (
            <div key={group.gender}>
              <p className="mb-2 text-xs font-bold text-black/40 uppercase tracking-widest">
                {GENDER_LABEL[group.gender]} voices ({group.items.length})
              </p>
              <div className="space-y-2">
                {group.items.map((voice) => (
                  <VoiceRow
                    key={voice.voiceURI}
                    voice={voice}
                    isSelected={voice.voiceURI === selectedVoiceURI}
                    previewLanguage={previewLanguage}
                    onSelect={selectVoice}
                    onPreview={previewVoice}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
