import { useState } from 'react';
import { errorMessage } from '../data/errors';
import { useApp } from '../state/AppState';
import { AppText, Button, ButtonRow, Field, Notice, Screen } from '../components/ui';
import { colors } from '../theme/tokens';

/** Email sign-in with a one-time code (no password, no link to open on another device). */
export function SignInScreen() {
  const { repo, setUser } = useApp();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sendCode = () => {
    if (busy || !/\S+@\S+/.test(email)) return;
    void run(async () => {
      await repo.auth.requestCode(email);
      setSent(true);
    });
  };
  const verify = () => {
    if (busy || code.trim().length < 6) return;
    void run(async () => {
      setUser(await repo.auth.verifyCode(email, code));
    });
  };
  return (
    <Screen title="Sign in" onSubmit={sent ? verify : sendCode}>
      <AppText>Your health record, kept in one place. Sign in with your email address.</AppText>
      {!sent ? (
        <>
          <Field label="Email address" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoFocus />
          <ButtonRow>
            <Button label="Send me a code" disabled={busy || !/\S+@\S+/.test(email)} onPress={sendCode} />
          </ButtonRow>
        </>
      ) : (
        <>
          <Notice title="Check your email">{`We sent a code to ${email.trim()}. Type it below.`}</Notice>
          <Field label="Code from the email" value={code} onChangeText={setCode} keyboardType="number-pad" autoFocus />
          <ButtonRow>
            <Button label="Sign in" disabled={busy || code.trim().length < 6} onPress={verify} />
            <Button variant="secondary" label="Use a different email" onPress={() => { setSent(false); setCode(''); }} />
          </ButtonRow>
        </>
      )}
      {error ? <AppText color={colors.attention} variant="label">{error}</AppText> : null}
    </Screen>
  );
}
