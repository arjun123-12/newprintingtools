'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import { CalendarDays, Download, FileText, Printer, UserRound } from 'lucide-react';
import { apiClient } from '@/services/api/client';
import Payment from './Payment';

type Invoice = {
  number: string; issued: string; due: string | null; customer: string; email: string;
  paid: boolean; subtotal: number; gst: number; shipping: number; total: number;
  items: { name: string; date: string; description: string; qty: number; rate: number; amount: number }[];
};
const money = (n: number) => 'A$' + n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = (v: string) => !v ? '—' : isNaN(Date.parse(v)) ? v :
  new Date(v).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const contact = 'sales@erryimprints.com.au';

export default function InvoicePage() {
  const { token } = useParams<{ token: string }>();
  return <InvoiceView key={token} path={'/invoice-payment/' + encodeURIComponent(token)} />;
}

function InvoiceView({ path }: { path: string }) {
  const [invoice, setInvoice] = useState<Invoice>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    apiClient.get<Invoice>(path, { signal: abort.signal }).then(res => setInvoice(res.data))
      .catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [path]);

  if (!invoice) return <main role="status" className="p-16 text-center">{failed
    ? 'Invoice unavailable. Please request a fresh link from ' + contact : 'Loading invoice…'}</main>;

  const inv = invoice;
  const due = inv.due ? date(inv.due) : 'On receipt';
  const totals = [
    ['Subtotal', inv.subtotal], ['GST', inv.gst], ['Shipping', inv.shipping], ['Invoice total (AUD)', inv.total],
  ] as const;

  async function download() {
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF();
    let y = 20;
    function line(text: string, size = 11) {
      doc.setFontSize(size);
      for (const row of doc.splitTextToSize(text, 170)) {
        if (y > 277) { doc.addPage(); y = 20; }
        doc.text(row, 20, y);
        y += size * 0.55;
      }
    }
    line('ERRY IMPRINTS', 18);
    line(contact + '    (08) 7226 5491');
    y += 6;
    line('Invoice ' + inv.number + (inv.paid ? '   PAID' : ''), 16);
    line('Issued ' + date(inv.issued) + '    Due ' + due);
    line([inv.customer, inv.email].filter(Boolean).join('    '));
    inv.items.forEach(item => {
      y += 5;
      line([item.date && date(item.date), item.name, item.description].filter(Boolean).join('    '));
      line(item.qty + ' x ' + money(item.rate) + ' = ' + money(item.amount) + ' ex GST');
    });
    y += 8;
    totals.forEach(([label, value]) => { if (value || label !== 'Shipping') line(label + '    ' + money(value), 13); });
    doc.save('Invoice-' + inv.number + '.pdf');
  }

  return <main className="min-h-screen bg-[radial-gradient(ellipse_at_top_right,#fbcfe8,transparent_32%),linear-gradient(135deg,#fafaff,#e8edfa)] px-3 pb-12 text-sm text-slate-900 print:bg-white">
    <div className="mx-auto max-w-6xl">
      <header className="flex flex-wrap items-center justify-between gap-3 py-6">
        <Image src="/assets/images/erry_imprints_logo.png" width={250} height={68} alt="Erry Imprints" className="h-auto w-56" />
        <div className="flex flex-wrap gap-4 text-xs font-medium"><a href="tel:+61872265491">(08) 7226 5491</a><a href={'mailto:' + contact}>{contact}</a><Link href="/">www.erryimprints.com.au</Link></div>
      </header>
      <article className="space-y-6 rounded-2xl border border-slate-200 bg-white p-4 shadow-xl sm:p-8 print:border-0 print:p-0 print:shadow-none">
        <div className="flex flex-wrap items-center gap-4">
          <FileText className="h-14 w-14 rounded-xl bg-pink-700 p-3 text-white" />
          <div><h1 className="mb-1 text-3xl font-bold">Invoice</h1>Invoice No. <strong className="rounded-full bg-slate-100 px-3 py-1">{inv.number}</strong></div>
          <strong className="ml-auto rounded-full bg-emerald-100 px-5 py-2 text-emerald-900">{inv.paid ? '✓ Paid' : !inv.due || inv.due === inv.issued ? 'Due on Receipt' : 'Due ' + due}</strong>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex gap-4 rounded-xl bg-slate-50 p-5"><UserRound /><div className="min-w-0 break-words">Billed To<strong className="block text-lg">{inv.customer}</strong>{inv.email}</div></div>
          <div className="flex items-center justify-around gap-2 rounded-xl bg-slate-50 p-5"><CalendarDays /><div>Invoice Date<strong className="block">{date(inv.issued)}</strong></div><div className="border-l pl-4">Due Date<strong className="block">{due}</strong></div></div>
        </div>
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-left text-xs sm:text-sm [&_td]:p-3 [&_th]:p-3">
            <thead className="bg-pink-700 text-white print:text-black"><tr><th>#</th><th>Service date</th><th>Product / Service</th><th>Description</th><th>Qty</th><th className="text-right">Rate</th><th className="text-right">Amount</th></tr></thead>
            <tbody>{inv.items.map((item, i) => <tr key={i} className="border-t even:bg-slate-50 print:break-inside-avoid">
              <td>{i+1}</td><td>{date(item.date)}</td><td>{item.name}</td><td className="max-w-sm whitespace-pre-wrap break-words">{item.description}</td>
              <td>{item.qty}</td><td className="text-right">{money(item.rate)}</td><td className="text-right font-semibold">{money(item.amount)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          <div className="rounded-xl bg-slate-50 p-5"><strong className="mb-2 block text-lg">Note</strong>Thank you for your business. Prices are in Australian dollars. Please contact us if you have any questions about this invoice.</div>
          <div className="overflow-hidden rounded-xl border">{totals.map(([label, value], i) => label === 'Shipping' && !value ? null :
            <div key={label} className={'flex justify-between px-5 py-3 ' + (i === 3 ? 'bg-pink-50 text-lg font-bold text-pink-800' : '')}><span>{label}</span>{money(value)}</div>)}</div>
        </div>
        {!inv.paid && <section className="py-3 text-center print:hidden"><Payment path={path} amount={money(inv.total)} onPaid={() => setInvoice({ ...inv, paid: true })} /></section>}
        <footer className="flex flex-wrap gap-6 rounded-xl bg-slate-50 p-5 font-medium print:hidden">
          <button onClick={download} className="flex gap-2"><Download size={18}/> Download Invoice (PDF)</button>
          <button onClick={() => window.print()} className="flex gap-2"><Printer size={18}/> Print Invoice</button>
          <a className="ml-auto" href={'mailto:' + contact}>Need help? {contact}</a>
        </footer>
      </article>
    </div>
  </main>;
}
