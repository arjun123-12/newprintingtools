import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import '@/css/hero.css';
import { Providers } from './providers';
import { ConditionalShell } from '@/components/customer/ConditionalShell';

const inter = localFont({
  src: [
    { path: '../../node_modules/@fontsource/inter/files/inter-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../../node_modules/@fontsource/inter/files/inter-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../../node_modules/@fontsource/inter/files/inter-latin-600-normal.woff2', weight: '600', style: 'normal' },
    { path: '../../node_modules/@fontsource/inter/files/inter-latin-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  display: 'swap',
  variable: '--font-inter',
});

export const metadata: Metadata = {
  title: 'Erry Imprints | Commercial & Retail Custom Online Printing',
  description:
    'High-impact custom printing for Australian businesses. Premium business cards, flyers, banners, signage, and merchandise with instant live pricing and fast dispatch.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en-AU" className={`${inter.variable} font-sans text-[16px]`}>
      <body className={`${inter.className} bg-slate-50 text-slate-900 min-h-screen flex flex-col font-sans antialiased text-base`}>
        <Providers>
          <ConditionalShell>{children}</ConditionalShell>
        </Providers>
      </body>
    </html>
  );
}
