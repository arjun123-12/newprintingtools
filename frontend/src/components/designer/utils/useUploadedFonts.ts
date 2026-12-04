'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { designAssetService, type DesignAsset } from '@/services/designAssetService';
import { formatImageUrl, getProxiedImageUrl } from '@/utils/imageUrl';
import type { FontFamilyItem } from './fonts';

export type UploadedFont = FontFamilyItem & { fontUrl: string; weight: string | number; style: string };

export function fontFamilyKey(value: string): string {
  return value.split(',')[0].replace(/['"]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

const fontFileExtension = /\.(?:ttf|otf|woff2?|eot)(?:[?#]|$)/i;

export function hasUploadedFontFile(asset: DesignAsset): boolean {
  return [asset.file_path, asset.file_url].some((path) => path && fontFileExtension.test(path));
}

export function isTextStyleAsset(asset: DesignAsset): boolean {
  return !hasUploadedFontFile(asset) && !asset.metadata?.fontFileName;
}

const previewFaces = new Set<string>();

export function useUploadedFonts(enabled = true) {
  const query = useInfiniteQuery({
    queryKey: ['designer-uploaded-fonts'],
    initialPageParam: 1,
    enabled,
    staleTime: 60_000,
    queryFn: ({ pageParam }) => designAssetService.getPublicAssets({
      asset_type: 'text', font_files: 1, page: pageParam, per_page: 30,
    }),
    getNextPageParam: (last) => last.current_page < last.last_page ? last.current_page + 1 : undefined,
  });
  const { data, fetchNextPage, hasNextPage, isFetching, isError } = query;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetching && !isError) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [enabled, data, fetchNextPage, hasNextPage, isFetching, isError]);

  const fonts = useMemo(() => {
    const list = new Map<string, UploadedFont>();
    for (const page of query.data?.pages ?? []) {
      for (const asset of page.data ?? []) {
        if (!hasUploadedFontFile(asset)) continue;
        const config = asset.fabric_json || {};
        const styleConfig = asset.metadata?.textStyle || {};
        const family = String(config.fontFamily || styleConfig.fontFamily || asset.metadata?.fontFamily || asset.name);
        const key = fontFamilyKey(family);
        const url = asset.file_url || asset.file_path;
        if (!key || !url || list.has(key)) continue;
        list.set(key, {
          id: asset.id,
          name: family.split(',')[0].replace(/['"]/g, '').trim(),
          family,
          category: 'custom',
          source: 'custom',
          fontUrl: getProxiedImageUrl(url) || formatImageUrl(url),
          weight: config.fontWeight || styleConfig.fontWeight || 'normal',
          style: config.fontStyle || styleConfig.fontStyle || 'normal',
        });
      }
    }
    return [...list.values()];
  }, [query.data]);
  useEffect(() => {
    if (!enabled || typeof FontFace === 'undefined') return;

    for (const font of fonts) {
      const key = JSON.stringify([font.name, font.fontUrl, font.weight, font.style]);
      if (previewFaces.has(key)) continue;
      try {
        const face = new FontFace(font.name, `url(${JSON.stringify(font.fontUrl)})`, {
          weight: String(font.weight),
          style: font.style,
          display: 'swap',
        });
        document.fonts.add(face);
        previewFaces.add(key);
      } catch {
        // A font with invalid preview metadata can still be handled on selection.
      }
    }
  }, [enabled, fonts]);

  return { ...query, fonts };
}
