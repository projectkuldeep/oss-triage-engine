import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'OSS Triage Engine',
  description: 'Detects open-source repository friction, drafts responses, and waits for human approval before dispatching.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
