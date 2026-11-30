'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Search, Check } from 'lucide-react';
import { loadCustomFont } from '../utils/fonts';
import { fontFamilyKey, useUploadedFonts, type UploadedFont } from '../utils/useUploadedFonts';

interface FontPickerPopoverProps {
  currentFamily: string;
  onSelectFamily: (family: string) => void;
  onClose: () => void;
  customFonts?: Array<{ name: string; family: string; url?: string }>;
}

export const FontPickerPopover: React.FC<FontPickerPopoverProps> = ({
  currentFamily,
  onSelectFamily,
  onClose,
  customFonts,
}) => {
  const [search, setSearch] = useState('');
  const uploaded = useUploadedFonts();
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  const localFonts: UploadedFont[] = (customFonts ?? []).map((font) => ({
    id: `local-${fontFamilyKey(font.family || font.name)}`,
    name: font.name,
    family: font.family || font.name,
    fontUrl: font.url || '',
    category: 'custom',
    source: 'custom',
    weight: 'normal',
    style: 'normal',
  }));
  const uniqueFonts = new Map(uploaded.fonts.map((font) => [fontFamilyKey(font.family), font]));
  localFonts.forEach((font) => uniqueFonts.set(fontFamilyKey(font.family), font));
  const filteredFonts = [...uniqueFonts.values()].filter((font) =>
    font.name.toLowerCase().includes(search.trim().toLowerCase())
  );

  const handleSelect = async (font: UploadedFont) => {
    if (font.fontUrl) await loadCustomFont(font.name, font.fontUrl, font.weight, font.style);
    onSelectFamily(font.family);
    onClose();
  };

  return (
    <div
      ref={popoverRef}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="absolute top-full left-0 mt-2 w-72 bg-white rounded-2xl shadow-2xl border border-gray-200 p-3 z-50 animate-in fade-in zoom-in-95 duration-100 select-none"
    >
      {/* Search Header */}
      <div className="relative mb-2.5">
        <Search className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          placeholder="Search fonts..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          autoFocus
          className="w-full pl-8 pr-3 py-1.5 text-xs bg-gray-100/80 border border-gray-200 rounded-xl text-gray-800 placeholder-gray-400 focus:outline-none focus:bg-white focus:border-blue-500 focus:ring-1 focus:ring-blue-500 transition"
        />
      </div>

      {/* Font List */}
      <div className="max-h-60 overflow-y-auto custom-scrollbar space-y-0.5 pr-1">
        {filteredFonts.map((font) => {
          const isSelected = fontFamilyKey(currentFamily) === fontFamilyKey(font.family);

          return (
            <button
              key={font.id}
              type="button"
              onClick={() => handleSelect(font)}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left transition ${
                isSelected
                  ? 'bg-blue-50/80 text-blue-700 font-semibold'
                  : 'hover:bg-gray-100 text-gray-800'
              }`}
            >
              <span style={{ fontFamily: font.family }} className="text-sm truncate">
                {font.name}
              </span>
              <div className="flex items-center gap-1.5 flex-shrink-0">
                {isSelected && <Check className="w-4 h-4 text-blue-600" />}
              </div>
            </button>
          );
        })}
        {!filteredFonts.length && <p className="px-3 py-2 text-xs text-gray-500">{uploaded.isPending ? 'Loading uploaded fonts…' : 'No uploaded fonts found.'}</p>}
        {uploaded.hasNextPage && <button type="button" disabled={uploaded.isFetchingNextPage} onClick={() => void uploaded.fetchNextPage()} className="w-full px-3 py-2 text-xs font-semibold text-violet-700">Load more fonts</button>}
      </div>
    </div>
  );
};
