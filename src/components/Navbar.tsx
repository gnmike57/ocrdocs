/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Sparkles, Fingerprint, Users, ShieldCheck } from 'lucide-react';

export type NavTab = 'identities' | 'copilot' | 'medicare';

interface NavbarProps {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
}

export const Navbar: React.FC<NavbarProps> = ({ activeTab, setActiveTab }) => {
  const tabs: Array<{ tab: NavTab; label: string; title?: string; tone: string }> = [
    { tab: 'identities', label: 'Identities', tone: 'text-matrix-400 border-matrix-500' },
    {
      tab: 'medicare',
      label: 'Medicare',
      title: 'Full Medicare index for the archive: every patient, checksum verdict, expiry dates and source documents',
      tone: 'text-cyan-300 border-cyan-500',
    },
    { tab: 'copilot', label: 'Copilot', tone: 'text-fuchsia-300 border-fuchsia-500' },
  ];
  return (
    <header className="border-b border-matrix-500/20 bg-black/80 backdrop-blur-sm sticky top-0 z-30">
      <div className="max-w-screen-2xl mx-auto px-3 sm:px-6 lg:px-8">
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-0 sm:gap-3">
          <div className="flex min-h-14 items-center gap-2.5 min-w-0">
            <div className="flex items-center justify-center text-matrix-400 text-glow-green shrink-0">
              <Fingerprint className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="glitch-heading font-bold text-matrix-400 text-[11px] sm:text-sm truncate">OCRD // OCR</span>
                <span className="bg-matrix-900/60 text-matrix-400 border border-matrix-500/40 text-[9px] font-mono tracking-wider px-1.5 py-0.5 uppercase hidden lg:inline">
                  DGX Cluster
                </span>
              </div>
            </div>
          </div>

          {/* On phones the navigation becomes a full-width second row: no clipped
              third tab and no page-level horizontal overflow. */}
          <nav className="-mx-3 flex w-[calc(100%+1.5rem)] items-center overflow-x-auto sm:mx-0 sm:w-auto sm:h-14" aria-label="Primary navigation">
            {tabs.map(({ tab, label, title, tone }) => {
              const active = activeTab === tab;
              const Icon = tab === 'identities' ? Users : tab === 'medicare' ? ShieldCheck : Sparkles;
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setActiveTab(tab)}
                  title={title}
                  aria-current={active ? 'page' : undefined}
                  className={`flex min-h-11 sm:h-full flex-1 sm:flex-none items-center justify-center gap-1.5 px-3 sm:px-5 text-[10px] sm:text-[11px] font-mono uppercase tracking-wider transition-all border-l first:border-l-0 sm:first:border-l border-matrix-500/15 shrink-0 ${
                    active
                      ? `bg-white/5 ${tone} border-b-2`
                      : 'text-slate-400 hover:text-slate-200 hover:bg-white/5'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      </div>
    </header>
  );
};
