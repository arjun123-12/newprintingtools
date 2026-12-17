'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { CustomerEnquiryInterceptor } from '@/components/enquiry/CustomerEnquiryInterceptor';

const Header = dynamic(() => import('@/components/customer/Header'));
const Footer = dynamic(() => import('@/components/customer/Footer'));
const EnquiryModal = dynamic(
  () => import('@/components/enquiry/EnquiryModal').then((m) => m.EnquiryModal),
  { ssr: false }
);
const AiSupportChatWidget = dynamic(
  () => import('@/components/chat/AiSupportChatWidget').then((m) => m.AiSupportChatWidget),
  { ssr: false }
);

export function ConditionalShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname.startsWith('/invoices/pay/')) return <>{children}</>;

  const isAdminPath = pathname.startsWith('/admin') || pathname.startsWith('/client-brief-admin');
  const isStandalone = pathname.startsWith('/admin') || pathname.startsWith('/design');

  if (isStandalone) {
    return (
      <CustomerEnquiryInterceptor>
        {children}
        {!isAdminPath && (
          <>
            <EnquiryModal />
            <AiSupportChatWidget />
          </>
        )}
      </CustomerEnquiryInterceptor>
    );
  }

  return (
    <CustomerEnquiryInterceptor>
      <div className="min-h-screen flex flex-col">
        <Header />
        <main className="flex-1 flex flex-col">{children}</main>
        <Footer />
        <EnquiryModal />
        <AiSupportChatWidget />
      </div>
    </CustomerEnquiryInterceptor>
  );
}
