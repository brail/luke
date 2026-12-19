import React from 'react';
import { Toaster } from 'sonner';

import Providers from '../components/Providers';
import { ToastDismisser } from '../components/ToastDismisser';

import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'LUKE',
  description: 'Piattaforma Luke',
  icons: {
    icon: '/favicon.svg',
    shortcut: '/favicon.svg',
    apple: '/favicon.svg',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="it">
      <body className="bg-background text-foreground">
        <Providers>{children}</Providers>
        <ToastDismisser />
        {/* Clickable above a modal, which turns pointer events off on everything outside it. */}
        <Toaster
          className="pointer-events-auto"
          position="bottom-right"
          richColors
          duration={2000}
          visibleToasts={3}
        />
      </body>
    </html>
  );
}
