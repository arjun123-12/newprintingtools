'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Lock,
  Unlock,
  CopyPlus,
  Trash2,
  MoreHorizontal,
  Group as GroupIcon,
  Ungroup,
  GripVertical,
} from 'lucide-react';
import { SelectedObjectState } from '@/types/designer';
import { CanvasManager } from '../canvas/CanvasManager';
import { MoreMenuPopover } from './MoreMenuPopover';

const AUTO_HIDE_DELAY_MS = 2500;
const DRAG_THRESHOLD_PX = 4;

interface ElementActionBarProps {
  selected: SelectedObjectState;
  canvasManager: CanvasManager | null;
  zoom: number;
  onOpenMore?: () => void;
  boundsRef?: React.RefObject<HTMLElement | null>;
}

export const ElementActionBar: React.FC<ElementActionBarProps> = ({
  selected,
  canvasManager,
  zoom,
  onOpenMore,
  boundsRef,
}) => {
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDraggingBar, setIsDraggingBar] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [isTransforming, setIsTransforming] = useState(false);
  const [isAutoHidden, setIsAutoHidden] = useState(false);
  const [revealTick, setRevealTick] = useState(0);

  const barRef = useRef<HTMLDivElement>(null);
  const animFrameRef = useRef<number | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const dragOffsetRef = useRef(dragOffset);
  dragOffsetRef.current = dragOffset;
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const justDraggedRef = useRef(false);

  const revealBar = useCallback(() => {
    setIsAutoHidden(false);
    setRevealTick((tick) => tick + 1);
  }, []);

  // Reset manual offset and show bar whenever selection changes
  useEffect(() => {
    setDragOffset({ x: 0, y: 0 });
    setIsMoreOpen(false);
    if (selected?.id) {
      revealBar();
    }
  }, [selected?.id, revealBar]);

  // Auto-hide after 2.5s when idle (paused while hovering, dragging, or menu is open)
  useEffect(() => {
    if (!coords || isTransforming || isAutoHidden || isHovered || isDraggingBar || isMoreOpen) {
      return;
    }

    const timer = window.setTimeout(() => {
      setIsAutoHidden(true);
    }, AUTO_HIDE_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [coords, isTransforming, isAutoHidden, isHovered, isDraggingBar, isMoreOpen, revealTick]);

  // Close popover when clicked outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('[data-designer-more-menu="true"]')) return;
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setIsMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Dragging logic for the floating bar
  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;

      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) {
        return;
      }

      if (!drag.moved) {
        drag.moved = true;
        setIsDraggingBar(true);
        setIsMoreOpen(false);
      }

      setDragOffset({
        x: drag.originX + dx,
        y: drag.originY + dy,
      });
    };

    const handlePointerUp = () => {
      const drag = dragStateRef.current;
      if (!drag) return;

      if (drag.moved) {
        justDraggedRef.current = true;
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 0);
        revealBar();
      }

      dragStateRef.current = null;
      setIsDraggingBar(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [revealBar]);

  // Update floating bar coordinates centered inside the active object
  const updatePosition = useCallback(() => {
    if (!canvasManager) return;
    const canvas = canvasManager.getCanvas();
    if (!canvas) return;

    const active = canvas.getActiveObject();
    if (active) {
      active.setCoords();
      const rect = active.getBoundingRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const centerX = (rect.left + rect.width / 2) * zoom;
        const centerY = (rect.top + rect.height / 2) * zoom;
        setCoords({ x: centerX, y: centerY });
        return;
      }
    }

    // Fallback using selected state coordinates scaled by zoom
    if (selected) {
      const selW = (selected.width || 0) * (selected.scaleX || 1);
      const selH = (selected.height || 0) * (selected.scaleY || 1);
      const centerX = (selected.left + selW / 2) * zoom;
      const centerY = (selected.top + selH / 2) * zoom;
      setCoords({ x: centerX, y: centerY });
    }
  }, [canvasManager, selected, zoom]);

  // Position updates on selection, position, or zoom change (only when object is stationary)
  useEffect(() => {
    if (!isTransforming) {
      updatePosition();
    }
  }, [
    selected?.id,
    selected?.left,
    selected?.top,
    selected?.width,
    selected?.height,
    selected?.scaleX,
    selected?.scaleY,
    selected?.angle,
    zoom,
    isTransforming,
    updatePosition,
  ]);

  // Canvas interaction listener:
  // HIDE floating action bar when moving/scaling/rotating/transforming
  // SHOW and REPOSITION floating action bar when object settles/stops moving (stationary)
  useEffect(() => {
    if (!canvasManager) return;
    const canvas = canvasManager.getCanvas();
    if (!canvas) return;

    // Immediately hide when movement or transform begins
    let isTransformingLocal = false;
    const handleTransformStart = () => {
      if (!isTransformingLocal) {
        isTransformingLocal = true;
        setIsTransforming(true);
        setIsMoreOpen(false);
        setDragOffset({ x: 0, y: 0 });
      }
    };

    // When movement finishes (object modified, mouse released, or selection settled),
    // show bar at the element center and start the auto-hide countdown
    const handleTransformEnd = () => {
      if (isTransformingLocal) {
        isTransformingLocal = false;
        setIsTransforming(false);
      }
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
      }
      animFrameRef.current = requestAnimationFrame(() => {
        animFrameRef.current = null;
        updatePosition();
        if (canvas.getActiveObject()) {
          revealBar();
        }
      });
    };

    canvas.on('object:moving', handleTransformStart);
    canvas.on('object:scaling', handleTransformStart);
    canvas.on('object:rotating', handleTransformStart);
    canvas.on('object:skewing', handleTransformStart);
    canvas.on('before:transform', handleTransformStart);

    canvas.on('object:modified', handleTransformEnd);
    canvas.on('mouse:up', handleTransformEnd);
    canvas.on('selection:created', handleTransformEnd);
    canvas.on('selection:updated', handleTransformEnd);

    // Initial position sync
    updatePosition();

    return () => {
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      canvas.off('object:moving', handleTransformStart);
      canvas.off('object:scaling', handleTransformStart);
      canvas.off('object:rotating', handleTransformStart);
      canvas.off('object:skewing', handleTransformStart);
      canvas.off('before:transform', handleTransformStart);

      canvas.off('object:modified', handleTransformEnd);
      canvas.off('mouse:up', handleTransformEnd);
      canvas.off('selection:created', handleTransformEnd);
      canvas.off('selection:updated', handleTransformEnd);
    };
  }, [canvasManager, updatePosition, revealBar]);

  if (!coords) return null;

  // Visible when stationary and not auto-hidden (or while user is interacting with the bar)
  const isVisible = !isTransforming && (!isAutoHidden || isHovered || isDraggingBar || isMoreOpen);
  const canGroupSelection = Boolean(canvasManager?.canGroup());
  const canUngroupSelection = Boolean(canvasManager?.canUngroup());

  const handleBarPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;

    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: dragOffsetRef.current.x,
      originY: dragOffsetRef.current.y,
      moved: false,
    };
  };

  const handleBarClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (justDraggedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      justDraggedRef.current = false;
    }
  };

  const handleToggleLock = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canvasManager) return;
    canvasManager.updateSelectedProperty('isLocked', !selected.isLocked);
    revealBar();
  };

  const handleDuplicate = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canvasManager || selected.isLocked) return;
    canvasManager.duplicateSelected();
    revealBar();
  };

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canvasManager || selected.isLocked) return;
    canvasManager.deleteSelected();
  };

  const handleMore = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsMoreOpen((prev) => !prev);
    revealBar();
    if (onOpenMore) {
      onOpenMore();
    }
  };

  return (
    <div
      style={{
        position: 'absolute',
        left: `${coords.x + dragOffset.x}px`,
        top: `${coords.y + dragOffset.y}px`,
        transform: 'translate(-50%, -50%)',
      }}
      className={`z-30 select-none ${isDraggingBar ? '' : 'transition-all duration-150'} ${
        isVisible ? 'opacity-100 pointer-events-auto scale-100' : 'opacity-0 pointer-events-none scale-95'
      }`}
    >
      <div
        ref={barRef}
        onPointerDown={handleBarPointerDown}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onClickCapture={handleBarClickCapture}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        className={`flex items-center gap-0 bg-white/95 backdrop-blur-md px-1 py-0.5 rounded-full shadow-[0_2px_10px_rgba(0,0,0,0.14)] border border-gray-200/90 text-gray-700 animate-in fade-in zoom-in-95 duration-100 ${
          isDraggingBar ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <span
          title="Drag toolbar"
          className="pl-0.5 pr-0.5 text-gray-400 flex items-center justify-center"
        >
          <GripVertical className="w-2.5 h-2.5" aria-hidden="true" />
        </span>

        {/* 1. Lock / Unlock */}
        <button
          type="button"
          onClick={handleToggleLock}
          title={selected.isLocked ? 'Unlock (Ctrl+L)' : 'Lock (Ctrl+L)'}
          className={`p-1 rounded-full transition flex items-center justify-center cursor-pointer ${
            selected.isLocked
              ? 'text-amber-600 bg-amber-50 hover:bg-amber-100'
              : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100/90'
          }`}
        >
          {selected.isLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
        </button>

        {/* 2. Duplicate (hidden if locked) */}
        {!selected.isLocked && (
          <button
            type="button"
            onClick={handleDuplicate}
            title="Duplicate (Ctrl+D)"
            className="p-1 rounded-full hover:bg-gray-100/90 text-gray-700 hover:text-gray-900 transition flex items-center justify-center cursor-pointer"
          >
            <CopyPlus className="w-3 h-3" />
          </button>
        )}

        <button
          type="button"
          disabled={!canGroupSelection}
          onClick={(e) => {
            e.stopPropagation();
            canvasManager?.groupSelected();
            revealBar();
          }}
          title={canGroupSelection ? 'Group selected objects (Ctrl+G)' : 'Select at least two unlocked objects to group'}
          aria-label="Group selected objects"
          className={`p-1 rounded-full transition flex items-center justify-center ${canGroupSelection
            ? 'hover:bg-violet-50 text-violet-700 hover:text-violet-800 cursor-pointer'
            : 'text-gray-300 cursor-not-allowed'}`}
        >
          <GroupIcon className="w-3 h-3" />
        </button>

        <button
          type="button"
          disabled={!canUngroupSelection}
          onClick={(e) => {
            e.stopPropagation();
            canvasManager?.ungroupSelected();
            revealBar();
          }}
          title={canUngroupSelection ? 'Ungroup selected objects (Ctrl+Shift+G)' : 'Select a group to ungroup'}
          aria-label="Ungroup selected objects"
          className={`p-1 rounded-full transition flex items-center justify-center ${canUngroupSelection
            ? 'hover:bg-violet-50 text-violet-700 hover:text-violet-800 cursor-pointer'
            : 'text-gray-300 cursor-not-allowed'}`}
        >
          <Ungroup className="w-3 h-3" />
        </button>

        {/* 3. Delete (hidden if locked) */}
        {!selected.isLocked && (
          <button
            type="button"
            onClick={handleDelete}
            title="Delete (Delete)"
            className="p-1 rounded-full hover:bg-red-50 text-gray-700 hover:text-red-600 transition flex items-center justify-center cursor-pointer"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        )}

        {/* 4. More actions (•••) */}
        <div className="relative">
          <button
            ref={moreButtonRef}
            type="button"
            onClick={handleMore}
            title="More actions"
            className={`p-1 rounded-full transition flex items-center justify-center cursor-pointer ${
              isMoreOpen
                ? 'bg-gray-200 text-gray-900'
                : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100/90'
            }`}
          >
            <MoreHorizontal className="w-3 h-3" />
          </button>

          {isMoreOpen && (
            <MoreMenuPopover
              selected={selected}
              canvasManager={canvasManager}
              onClose={() => setIsMoreOpen(false)}
              align="left"
              anchorRef={moreButtonRef}
              boundsRef={boundsRef}
            />
          )}
        </div>
      </div>
    </div>
  );
};
