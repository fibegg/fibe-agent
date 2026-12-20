import { useUiEffectsEnabled } from '../use-ui-effects';

/**
 * Shows the whole status text at once so it never reads as a word cut in half.
 * With UI effects on, each new text fades in once instead of retyping in a loop.
 */
export function TypewriterText({ text }: { text: string }) {
  const uiEffectsEnabled = useUiEffectsEnabled();
  if (!uiEffectsEnabled) return text;
  return (
    <span key={text} className="animate-thinking-fade">
      {text}
    </span>
  );
}
