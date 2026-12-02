import { useEffect, useRef, useState } from 'react';
import { Button, Field, Input, Notice } from './ui';
import { errorMessage } from '../lib/api';
import {
  desktopTelegramLogin,
  type DesktopTelegramLoginEvent,
  type DesktopTelegramLoginRequest,
} from '../lib/desktop';

type Step = 'checking' | 'idle' | 'phone' | 'code' | 'password' | 'done';

/**
 * Logs the Instinct link in to Telegram without a terminal: phone number, the code Telegram
 * sends, and the two-step password when the account has one. What is typed goes to the
 * bundled bridge and is not kept here.
 */
export function TelegramLogin() {
  const [step, setStep] = useState<Step>('checking');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  async function send(
    request: DesktopTelegramLoginRequest,
  ): Promise<DesktopTelegramLoginEvent | null> {
    setBusy(true);
    setError('');
    try {
      const event = await desktopTelegramLogin(request);
      if (!mounted.current) return null;
      if (event.event === 'error') {
        setError(event.message);
        return null;
      }
      return event;
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void send({ cmd: 'status' }).then((event) => {
      if (event?.event === 'status') setStep(event.authorized ? 'done' : 'idle');
      else setStep('idle');
    });
    return () => {
      mounted.current = false;
      void desktopTelegramLogin({ cmd: 'cancel' }).catch(() => {});
    };
  }, []);

  function next(event: DesktopTelegramLoginEvent | null) {
    if (!event) return;
    if (event.event === 'code_sent') setStep('code');
    else if (event.event === 'need_password') setStep('password');
    else if (event.event === 'logged_in') {
      setCode('');
      setPassword('');
      setStep('done');
    }
  }

  async function cancel() {
    setCode('');
    setPassword('');
    await desktopTelegramLogin({ cmd: 'cancel' }).catch(() => {});
    setStep('idle');
    setError('');
  }

  return (
    <div className="telegram-login">
      <h4>Telegram login</h4>
      {step === 'checking' && <p className="field-hint">Checking the Telegram login.</p>}
      {step === 'done' && (
        <p className="field-hint">
          Logged in to Telegram. The Instinct link picks this login up with your next message.{' '}
          <Button type="button" variant="ghost" size="sm" onClick={() => setStep('idle')}>
            Log in again
          </Button>
        </p>
      )}
      {step === 'idle' && (
        <>
          <p className="field-hint">
            Log in once with your Telegram account so Lume can talk to Instinct. Lume asks for your
            phone number, then the code Telegram sends you.
          </p>
          <Button type="button" size="sm" onClick={() => setStep('phone')}>
            Log in to Telegram
          </Button>
        </>
      )}
      {step === 'phone' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send({ cmd: 'start', phone }).then(next);
          }}
        >
          <Field label="Phone number">
            <Input
              value={phone}
              inputMode="tel"
              autoComplete="off"
              placeholder="+201234567890"
              onChange={(event) => setPhone(event.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy || !phone.trim()}>
            {busy ? 'Sending' : 'Send the code'}
          </Button>{' '}
          <Button type="button" variant="ghost" size="sm" onClick={() => void cancel()}>
            Cancel
          </Button>
        </form>
      )}
      {step === 'code' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send({ cmd: 'code', code }).then(next);
          }}
        >
          <p className="field-hint">
            Telegram sent a code to your Telegram app on another device. Enter it here.
          </p>
          <Field label="Code">
            <Input
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              onChange={(event) => setCode(event.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy || !code.trim()}>
            {busy ? 'Checking' : 'Continue'}
          </Button>{' '}
          <Button type="button" variant="ghost" size="sm" onClick={() => void cancel()}>
            Cancel
          </Button>
        </form>
      )}
      {step === 'password' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send({ cmd: 'password', password }).then(next);
          }}
        >
          <p className="field-hint">This account has two-step verification. Enter its password.</p>
          <Field label="Two-step verification password">
            <Input
              type="password"
              value={password}
              autoComplete="off"
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy || !password}>
            {busy ? 'Checking' : 'Log in'}
          </Button>{' '}
          <Button type="button" variant="ghost" size="sm" onClick={() => void cancel()}>
            Cancel
          </Button>
        </form>
      )}
      {error && <Notice onDismiss={() => setError('')}>{error}</Notice>}
    </div>
  );
}
