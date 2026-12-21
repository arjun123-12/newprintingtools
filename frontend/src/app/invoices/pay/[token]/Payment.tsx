import { useEffect, useRef, useState } from 'react';
import { CreditCard, LockKeyhole } from 'lucide-react';
import { apiClient } from '@/services/api/client';
import { isAxiosError } from 'axios';

type Session = { authkey: string; script: string };
type Controller = { submit: (callback: (code: string) => void) => void };

export default function Payment({ path, amount, onPaid }: { onPaid: () => void; path: string; amount: string }) {
  const [session, setSession] = useState<Session>();
  const [controller, setController] = useState<Controller>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);

  useEffect(() => {
    if (!session) return;
    let mounted = true;
    const script = document.createElement('script');
    const fail = () => {
      if (!mounted) return;
      setError('Secure card fields could not load. Please try again.');
      setSession(undefined);
    };
    const timeout = window.setTimeout(fail, 30000);
    const setup = () => {
      if (!mounted) return;
      const gateway = window.BPOINT?.txn?.authkey;
      if (!gateway) return fail();
      try {
        gateway.setupIframeFields(session.authkey, {
          card: {
            number: { selector: '#card-number' }, name: { selector: '#card-name' },
            expiry: { month: { selector: '#card-month' }, year: { selector: '#card-year' } },
            cvn: { selector: '#card-cvn' },
          },
          fieldClasses: { focused: 'ring-2', invalid: 'ring-red-600', valid: 'ring-green-600' },
          styles: { default: { 'font-size': '16px', color: '#0f172a' } },
          onFormLoaded: (form: Controller) => {
            clearTimeout(timeout);
            if (mounted) setController(form);
          },
          onFormLoadError: fail,
        });
      } catch { fail(); }
    };
    if (window.BPOINT?.txn?.authkey) setup();
    else {
      script.src = session.script;
      script.onload = setup;
      script.onerror = fail;
      document.body.appendChild(script);
    }
    return () => { mounted = false; clearTimeout(timeout); script.remove(); };
  }, [session]);

  function finish() {
    setBusy(false);
    active.current = false;
  }

  function failure(err: unknown) {
    const status = isAxiosError(err) && err.response?.status;
    if (status === 409) onPaid();
    else setError(!session ? 'Online payment is unavailable. Try again later or contact us.'
      : status === 402 ? 'Payment declined. Please try again.'
      : 'Payment unconfirmed. Check your bank or contact us before retrying.');
    setController(undefined);
    setSession(undefined);
    finish();
  }

  async function pay() {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    try {
      if (!session) {
        setSession((await apiClient.post<Session>(path + '/payment-session')).data);
        finish();
        return;
      }
      controller!.submit(async code => {
        if (code !== 'success') {
          setError('Check your card details and try again.');
          finish();
          return;
        }
        try {
          const { data } = await apiClient.post(path + '/process-payment', { authkey: session.authkey });
          if (!data.paid) throw new Error();

          onPaid();
          finish();
        } catch (err) { failure(err); }
      });
    } catch (err) { failure(err); }
  }

  return <>
    <h2 className="flex items-center justify-center gap-2 text-2xl font-bold"><LockKeyhole /> Pay Now</h2>
    <p className="my-3">Pay this invoice securely online using a credit or debit card.</p>
    {session && <div className="mx-auto mb-4 grid max-w-md grid-cols-3 gap-3 text-left">
      {Object.entries({ name: 'Name on card', number: 'Card number', month: 'Month', year: 'Year', cvn: 'CVN' }).map(([id, label], i) =>
        <div key={id} className={i < 2 ? 'col-span-3' : ''}>{label}
          <div id={'card-' + id} className="mt-1 h-12 rounded-lg border border-slate-300 p-2 [&_iframe]:h-full [&_iframe]:w-full" />
        </div>)}
    </div>}
    {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
    <button disabled={busy || (!!session && !controller)} onClick={pay}
      className="mx-auto flex w-full max-w-md items-center justify-center gap-3 rounded-xl bg-gradient-to-r from-cyan-600 via-sky-600 to-slate-900 p-4 text-lg font-bold text-white shadow-md shadow-cyan-900/15 transition hover:brightness-105 disabled:opacity-60">
      <CreditCard /> {busy ? 'Please wait…' : session && !controller ? 'Loading secure fields…' : (session ? 'Confirm ' : 'Pay ') + amount + ' Now →'}
    </button>
    <p className="mt-4 text-xs text-slate-600">Secure payment · BPOINT by Commonwealth Bank</p>
  </>;
}
