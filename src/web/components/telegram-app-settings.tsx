import { useState } from 'react';
import { Button, Field, Input, Notice } from './ui';
import { errorMessage } from '../lib/api';
import { saveDesktopTelegram, type DesktopSettings } from '../lib/desktop';
import { TelegramLogin } from './telegram-login';

function savedMessage(result: { configured: boolean; removed: boolean }) {
  if (result.removed) return 'Removed. The Instinct link stays off.';
  if (result.configured) return 'Saved. The link turns on the next time Lume starts.';
  return 'Saved. The link stays off until both values are saved.';
}

/**
 * The Telegram app Lume uses to reach Instinct. Both values are needed before the link can
 * start, so this is the one place they are entered. They are kept the way every other
 * desktop secret is kept: encrypted by the computer's key store, never shown again.
 */
export function TelegramAppSettings({
  settings,
  onSaved,
}: {
  settings: DesktopSettings | null;
  onSaved(): void;
}) {
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ configured: boolean; removed: boolean } | null>(null);
  const configured = Boolean(settings?.telegram?.configured);

  async function save(next: { apiId?: string; apiHash?: string }, removed = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const saved = await saveDesktopTelegram(next);
      setApiId('');
      setApiHash('');
      setResult({ configured: Boolean(saved.telegram?.configured), removed });
      onSaved();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    if (!apiId.trim() && !apiHash.trim()) {
      setError('Enter the api_id and api_hash from your Telegram app.');
      return;
    }
    void save({ apiId, apiHash });
  }

  return (
    <div className="telegram-app">
      <p className="field-hint">
        Lume reaches Instinct over Telegram with its own Telegram app. Create one at my.telegram.org
        and paste its two values here. They are stored encrypted on this computer, and Lume never
        shows them again.
      </p>
      <Field label="api_id">
        <Input
          value={apiId}
          onChange={(event) => setApiId(event.target.value)}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          placeholder={configured ? 'Saved' : '1234567'}
        />
      </Field>
      <Field label="api_hash">
        <Input
          value={apiHash}
          onChange={(event) => setApiHash(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder={configured ? 'Saved' : '32 letters and numbers'}
        />
      </Field>
      <div className="account-preference-row">
        <span>
          {configured
            ? 'Saved on this computer. The link turns on when Lume starts.'
            : 'Not set. The Instinct link stays off until both values are saved.'}
        </span>
        <span className="telegram-app-actions">
          {configured && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void save({ apiId: '', apiHash: '' }, true)}
            >
              Remove
            </Button>
          )}
          <Button type="button" size="sm" disabled={busy} onClick={submit}>
            {busy ? 'Saving' : 'Save'}
          </Button>
        </span>
      </div>
      {result && (
        <Notice kind={result.configured ? 'success' : 'info'}>{savedMessage(result)}</Notice>
      )}
      {error && <Notice onDismiss={() => setError('')}>{error}</Notice>}
      {configured && <TelegramLogin />}
    </div>
  );
}
