'use client';

import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Search, Check } from 'lucide-react';
import { type FontFamilyItem, loadCustomFont } from '../utils/fonts';
import { fontFamilyKey, useUploadedFonts, type UploadedFont } from '../utils/useUploadedFonts';

interface FontSelectorProps {
  value?: string;
  onChange: (fontFamily: string, fontItem?: FontFamilyItem) => void;
}

export const FontSelector: React.FC<FontSelectorProps> = ({
  value = 'Inter, sans-serif',
  onChange,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const uploaded = useUploadedFonts(isOpen);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const currentFont = uploaded.fonts.find((font) => fontFamilyKey(font.family) === fontFamilyKey(value));
  const currentLabel = currentFont?.name || value.split(',')[0].replace(/['"]/g, '').trim() || 'Select font';

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const filteredFonts = uploaded.fonts.filter((font) => font.name.toLowerCase().includes(search.trim().toLowerCase()));

  const handleSelectFont = async (font: UploadedFont) => {
    await loadCustomFont(font.name, font.fontUrl, font.weight, font.style);
    onChange(font.family, font);
    setIsOpen(false);
  };

  return (
    <div className="relative w-full" ref={dropdownRef}>
      <label className="text-[11px] font-semibold text-gray-600 block mb-1">
        Font Family
      </label>

      {/* Selector Trigger Button */}
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-xs font-medium text-gray-800 transition shadow-2xs focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
      >
        <span className="truncate font-medium" style={{ fontFamily: value }}>
          {currentLabel}
        </span>
        <ChevronDown className="w-3.5 h-3.5 text-gray-400 flex-shrink-0 ml-1.5" />
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <div className="absolute left-0 top-full mt-1.5 w-72 bg-white border border-gray-200 rounded-xl shadow-2xl z-50 overflow-hidden py-2 animate-in fade-in duration-100">
          {/* Search Bar */}
          <div className="px-3 pb-2 border-b border-gray-100">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search fonts..."
                autoFocus
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-800 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
              />
            </div>

          </div>

          {/* Font List */}
          <div className="max-h-60 overflow-y-auto custom-scrollbar py-1">
            {filteredFonts.length > 0 ? (
              filteredFonts.map((font) => {
                const isSelected = font.id === currentFont?.id;
                return (
                  <button
                    key={font.id}
                    type="button"
                    onClick={() => handleSelectFont(font)}
                    className={`w-full text-left px-3.5 py-2 text-xs transition flex items-center justify-between ${
                      isSelected
                        ? 'bg-blue-50 text-blue-700 font-semibold'
                        : 'text-gray-700 hover:bg-gray-50 hover:text-gray-900'
                    }`}
                  >
                    <div className="flex flex-col">
                      <span className="text-sm" style={{ fontFamily: font.family }}>
                        {font.name}
                      </span>
                      <span className="text-[9px] text-gray-400 capitalize">{font.category}</span>
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-blue-600 flex-shrink-0" />}
                  </button>
                );
              })
            ) : (
              <div className="px-4 py-6 text-center text-xs text-gray-400">
                {uploaded.isPending ? 'Loading uploaded fonts…' : 'No uploaded fonts found.'}
              </div>
            )}
            {uploaded.hasNextPage && <button type="button" disabled={uploaded.isFetchingNextPage} onClick={() => void uploaded.fetchNextPage()} className="w-full px-3 py-2 text-xs font-semibold text-violet-700">Load more fonts</button>}
          </div>
        </div>
      )}
    </div>
  );
};
