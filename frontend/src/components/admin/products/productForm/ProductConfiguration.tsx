'use client';

import React, { useState } from 'react';
import { FormSection, FormGrid, AdminNumberInput, AdminSwitch, AdminSelect } from '@/components/admin/shared';
import { ProductFormData, FormErrors, AutoResizeSizeOption } from './types';
import { Plus, Trash2, Scaling } from 'lucide-react';

const STANDARD_RESIZE_PRESETS: Array<Omit<AutoResizeSizeOption, 'id'>> = [
  { name: 'A3', width_mm: 297, height_mm: 420 },
  { name: 'A4', width_mm: 210, height_mm: 297 },
  { name: 'A5', width_mm: 148, height_mm: 210 },
  { name: 'A2', width_mm: 420, height_mm: 594 },
  { name: 'A6', width_mm: 105, height_mm: 148 },
  { name: 'DL', width_mm: 99, height_mm: 210 },
];

interface ProductConfigurationProps {
  formData: ProductFormData;
  setFormData: React.Dispatch<React.SetStateAction<ProductFormData>>;
  errors: FormErrors;
}

export const ProductConfiguration: React.FC<ProductConfigurationProps> = ({
  formData,
  setFormData,
  errors,
}) => {
  const [pendingSidesCount, setPendingSidesCount] = useState<number | null>(null);

  const handleSidesChange = (newCount: number) => {
    if (newCount === formData.sides_count) return;

    if (newCount < formData.sides_count) {
      // Need confirmation
      setPendingSidesCount(newCount);
    } else {
      // Add sides
      setFormData(prev => {
        const newSides = [...prev.sides];
        for (let i = prev.sides_count; i < newCount; i++) {
          const sideName = i === 0 ? 'Front' : i === 1 ? 'Back' : `Side ${i + 1}`;
          const sideType = i === 0 ? 'front' : i === 1 ? 'back' : 'inside';
          newSides.push({
            side_number: i + 1,
            name: sideName,
            type: sideType,
            sort_order: i + 1,
            is_active: true,
            print_areas: []
          });
        }
        return { ...prev, sides_count: newCount, sides: newSides };
      });
    }
  };

  const confirmSideReduction = () => {
    if (pendingSidesCount === null) return;
    setFormData(prev => ({
      ...prev,
      sides_count: pendingSidesCount,
      sides: prev.sides.slice(0, pendingSidesCount)
    }));
    setPendingSidesCount(null);
  };

  const cancelSideReduction = () => {
    setPendingSidesCount(null);
  };

  return (
    <FormSection
      title="Product Configuration"
      description="Production timing, order minimums, online design features, and visibility controls."
    >
      <div className="space-y-6">
        <section className="rounded-2xl border border-violet-200 bg-violet-50/60 p-4 sm:p-5">
          <div className="mb-4">
            <h3 className="text-sm font-bold text-slate-900">Customer Artwork Module</h3>
            <p className="mt-1 text-xs text-slate-600">Set the shape and artwork guidance shown in the customer designer. Existing size, bleed, and pricing settings stay unchanged.</p>
          </div>
          <label className="flex items-start gap-3 rounded-xl border border-violet-100 bg-white p-3">
            <input type="checkbox" checked={formData.artwork_module.enabled} onChange={(e) => setFormData((prev) => ({ ...prev, artwork_module: { ...prev.artwork_module, enabled: e.target.checked } }))} className="mt-0.5 h-4 w-4 accent-violet-600" />
            <span><span className="block text-sm font-semibold text-slate-800">Enable shaped artwork canvas</span><span className="mt-0.5 block text-xs text-slate-500">Show the configured cut shape and product guidance in the artwork editor.</span></span>
          </label>
          {formData.artwork_module.enabled && <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Module type
              <select value={formData.artwork_module.type} onChange={(e) => setFormData((prev) => ({ ...prev, artwork_module: { ...prev.artwork_module, type: e.target.value as typeof prev.artwork_module.type } }))} className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                <option value="generic">General artwork</option><option value="sticker">Sticker</option><option value="label">Label</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-700">Artwork / cut shape
              <select value={formData.artwork_module.shape} onChange={(e) => setFormData((prev) => ({ ...prev, artwork_module: { ...prev.artwork_module, shape: e.target.value as typeof prev.artwork_module.shape } }))} className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                <option value="rectangle">Rectangle</option><option value="rounded_rectangle">Rounded rectangle</option><option value="circle">Circle</option><option value="oval">Oval</option><option value="pill">Pill</option><option value="custom_die_cut">Custom die-cut (rectangular preview guide)</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-700">Cut-line color
              <input type="color" value={formData.artwork_module.cut_line_color} onChange={(e) => setFormData((prev) => ({ ...prev, artwork_module: { ...prev.artwork_module, cut_line_color: e.target.value } }))} className="mt-1.5 block h-10 w-full cursor-pointer rounded-lg border border-slate-300 bg-white p-1" />
            </label>
            <label className="text-xs font-semibold text-slate-700">Customer guidance
              <input maxLength={500} value={formData.artwork_module.customer_note} onChange={(e) => setFormData((prev) => ({ ...prev, artwork_module: { ...prev.artwork_module, customer_note: e.target.value } }))} placeholder="Example: Keep important text inside the cut line." className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal" />
            </label>
          </div>}
        </section>

        <section className="rounded-2xl border border-cyan-200 bg-cyan-50/40 p-4 sm:p-5">
          <h3 className="text-sm font-bold text-slate-900">Customer-selected print size</h3>
          <p className="mt-1 text-xs text-slate-600">Customers can enter a width and height before opening the editor. Pricing uses the product’s square metre rate.</p>
          <label className="mt-3 flex items-start gap-3 rounded-xl border border-cyan-100 bg-white p-3 cursor-pointer">
            <input type="checkbox" checked={Boolean(formData.artwork_module.customer_size?.enabled)} onChange={(e) => setFormData(prev => ({ ...prev, artwork_module: { ...prev.artwork_module, customer_size: { ...(prev.artwork_module.customer_size ?? { min_width_mm: 50, max_width_mm: 1000, min_height_mm: 50, max_height_mm: 1000 }), enabled: e.target.checked } } }))} className="mt-0.5 h-4 w-4 accent-cyan-600" />
            <span><span className="block text-sm font-semibold text-slate-800">Let customers choose width and height</span><span className="mt-0.5 block text-xs text-slate-500">Only shown for this product. Set limits below; the server checks them again.</span></span>
          </label>
          {formData.artwork_module.customer_size?.enabled && <div className="mt-3 grid grid-cols-2 gap-3 rounded-xl border border-cyan-100 bg-white p-3 sm:grid-cols-4">
            {([['min_width_mm', 'Min width'], ['max_width_mm', 'Max width'], ['min_height_mm', 'Min height'], ['max_height_mm', 'Max height']] as const).map(([field, label]) => <label key={field} className="text-xs font-semibold text-slate-700">{label} (mm)<input type="number" min={1} max={20000} step="any" value={formData.artwork_module.customer_size?.[field] ?? ''} onChange={e => setFormData(prev => ({ ...prev, artwork_module: { ...prev.artwork_module, customer_size: { ...(prev.artwork_module.customer_size ?? { enabled: true, min_width_mm: 50, max_width_mm: 1000, min_height_mm: 50, max_height_mm: 1000 }), [field]: Number(e.target.value) } } }))} className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" /></label>)}
          </div>}
          {errors.customer_size && <p role="alert" className="mt-2 text-xs font-medium text-rose-700">{errors.customer_size}</p>}
        </section>

        {/* Product-Specific Canva-Style Auto Resize Settings */}
        <section className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900">
                <Scaling className="h-4 w-4 text-indigo-600" />
                <span>Canva-Style Auto Resize &amp; Smart Scaling</span>
              </h3>
              <p className="mt-1 text-xs text-slate-600">
                Enable for multi-size print products (such as posters) so customers can resize designs between configured dimensions in the studio.
              </p>
            </div>
          </div>

          {(() => {
            const autoResize = formData.artwork_module.auto_resize ?? {
              enabled: false,
              allow_custom_size: false,
              sizes: [],
            };

            const updateAutoResize = (
              updater: (prev: NonNullable<typeof formData.artwork_module.auto_resize>) => NonNullable<typeof formData.artwork_module.auto_resize>
            ) => {
              setFormData((prev) => {
                const current = prev.artwork_module.auto_resize ?? {
                  enabled: false,
                  allow_custom_size: false,
                  sizes: [],
                };
                return {
                  ...prev,
                  artwork_module: {
                    ...prev.artwork_module,
                    auto_resize: updater(current),
                  },
                };
              });
            };

            const handleToggleAutoResize = (enabled: boolean) => {
              updateAutoResize((current) => {
                if (enabled && current.sizes.length === 0) {
                  return {
                    ...current,
                    enabled: true,
                    sizes: [
                      { id: 'size-a3', name: 'A3', width_mm: 297, height_mm: 420 },
                      { id: 'size-a4', name: 'A4', width_mm: 210, height_mm: 297 },
                      { id: 'size-a5', name: 'A5', width_mm: 148, height_mm: 210 },
                    ],
                  };
                }
                return { ...current, enabled };
              });
            };

            const handleAddPreset = (preset: Omit<AutoResizeSizeOption, 'id'>) => {
              updateAutoResize((current) => {
                const exists = current.sizes.some(
                  (s) =>
                    s.name.trim().toLowerCase() === preset.name.toLowerCase() ||
                    (Number(s.width_mm) === preset.width_mm && Number(s.height_mm) === preset.height_mm)
                );
                if (exists) return current;
                return {
                  ...current,
                  sizes: [
                    ...current.sizes,
                    {
                      id: `size-${preset.name.toLowerCase().replace(/[^a-z0-9]/g, '')}-${Date.now()}`,
                      ...preset,
                    },
                  ],
                };
              });
            };

            const handleAddEmptySize = () => {
              updateAutoResize((current) => ({
                ...current,
                sizes: [
                  ...current.sizes,
                  {
                    id: `size-custom-${Date.now()}`,
                    name: `Size ${current.sizes.length + 1}`,
                    width_mm: Number(formData.width_mm) || 210,
                    height_mm: Number(formData.height_mm) || 297,
                  },
                ],
              }));
            };

            const handleSizeFieldChange = (
              index: number,
              field: keyof AutoResizeSizeOption,
              value: string
            ) => {
              updateAutoResize((current) => ({
                ...current,
                sizes: current.sizes.map((item, idx) => {
                  if (idx !== index) return item;
                  if (field === 'name') {
                    return { ...item, name: value };
                  }
                  if (field === 'bleed_mm' || field === 'safe_area_mm') {
                    return { ...item, [field]: value === '' ? null : Math.max(0, Number(value) || 0) };
                  }
                  if (field === 'width_mm' || field === 'height_mm') {
                    return { ...item, [field]: Math.max(1, Number(value) || 1) };
                  }
                  return item;
                }),
              }));
            };

            const handleRemoveSize = (index: number) => {
              updateAutoResize((current) => ({
                ...current,
                sizes: current.sizes.filter((_, idx) => idx !== index),
              }));
            };

            return (
              <div className="space-y-4">
                <label className="flex items-start gap-3 rounded-xl border border-indigo-100 bg-white p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoResize.enabled}
                    onChange={(e) => handleToggleAutoResize(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-indigo-600"
                  />
                  <span>
                    <span className="block text-sm font-semibold text-slate-800">Enable Auto Resize</span>
                    <span className="mt-0.5 block text-xs text-slate-500">
                      Displays a Canva-style Resize button with Normal Resize and Smart Resize options inside the designer.
                    </span>
                  </span>
                </label>

                {autoResize.enabled && (
                  <div className="space-y-4 rounded-xl border border-indigo-100 bg-white p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Supported Print Sizes ({autoResize.sizes.length})
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {STANDARD_RESIZE_PRESETS.map((preset) => (
                          <button
                            key={preset.name}
                            type="button"
                            onClick={() => handleAddPreset(preset)}
                            className="rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-1 text-[11px] font-semibold text-indigo-700 transition hover:bg-indigo-100"
                          >
                            + {preset.name} ({preset.width_mm}×{preset.height_mm})
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={handleAddEmptySize}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-50"
                        >
                          <Plus className="h-3 w-3" />
                          Add Size
                        </button>
                      </div>
                    </div>

                    {autoResize.sizes.length === 0 ? (
                      <p className="rounded-lg border border-dashed border-slate-200 py-4 text-center text-xs text-slate-500">
                        Add at least one size preset (e.g. A3, A4, A5) or enable custom dimensions below.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {autoResize.sizes.map((size, idx) => (
                          <div
                            key={size.id || idx}
                            className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 bg-slate-50/60 p-2.5 sm:grid-cols-[1.2fr_1fr_1fr_0.9fr_0.9fr_auto] sm:items-end"
                          >
                            <label className="text-[11px] font-semibold text-slate-600">
                              Size Name
                              <input
                                type="text"
                                value={size.name}
                                onChange={(e) => handleSizeFieldChange(idx, 'name', e.target.value)}
                                placeholder="A3"
                                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900"
                              />
                            </label>
                            <label className="text-[11px] font-semibold text-slate-600">
                              Width (mm)
                              <input
                                type="number"
                                min={1}
                                step="any"
                                value={size.width_mm}
                                onChange={(e) => handleSizeFieldChange(idx, 'width_mm', e.target.value)}
                                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900"
                              />
                            </label>
                            <label className="text-[11px] font-semibold text-slate-600">
                              Height (mm)
                              <input
                                type="number"
                                min={1}
                                step="any"
                                value={size.height_mm}
                                onChange={(e) => handleSizeFieldChange(idx, 'height_mm', e.target.value)}
                                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900"
                              />
                            </label>
                            <label className="text-[11px] font-semibold text-slate-600">
                              Bleed (mm)
                              <input
                                type="number"
                                min={0}
                                step="any"
                                placeholder="Default"
                                value={size.bleed_mm ?? ''}
                                onChange={(e) => handleSizeFieldChange(idx, 'bleed_mm', e.target.value)}
                                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900"
                              />
                            </label>
                            <label className="text-[11px] font-semibold text-slate-600">
                              Safe (mm)
                              <input
                                type="number"
                                min={0}
                                step="any"
                                placeholder="Default"
                                value={size.safe_area_mm ?? ''}
                                onChange={(e) => handleSizeFieldChange(idx, 'safe_area_mm', e.target.value)}
                                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-900"
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => handleRemoveSize(idx)}
                              title="Remove size"
                              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <label className="flex items-center gap-2.5 pt-1 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(autoResize.allow_custom_size)}
                        onChange={(e) =>
                          updateAutoResize((current) => ({
                            ...current,
                            allow_custom_size: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 accent-indigo-600"
                      />
                      <span>Allow customer to enter custom dimensions (mm) when resizing</span>
                    </label>
                  </div>
                )}
              </div>
            );
          })()}
        </section>
        <FormGrid cols={2} gap="md">
          <div className="sm:col-span-2">
            <AdminSelect
              label="Number of Sides / Pages"
              value={formData.sides_count.toString()}
              onChange={(e) => handleSidesChange(parseInt(e.target.value, 10))}
              options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
              helperText="Determines how many independent printable surfaces or pages the user can design."
            />
            {pendingSidesCount !== null && (
              <div className="mt-2 p-3 bg-amber-50 border border-amber-200 rounded-xl text-sm flex flex-col sm:flex-row items-center justify-between gap-3 animate-in fade-in slide-in-from-top-2">
                <span className="text-amber-800 font-medium">
                  Reducing sides from {formData.sides_count} to {pendingSidesCount} will delete existing configuration for the removed sides. Continue?
                </span>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={cancelSideReduction} className="px-3 py-1.5 text-xs font-semibold text-gray-600 bg-white border border-gray-300 rounded hover:bg-gray-50">Cancel</button>
                  <button type="button" onClick={confirmSideReduction} className="px-3 py-1.5 text-xs font-semibold text-white bg-amber-600 rounded hover:bg-amber-700">Yes, Remove Sides</button>
                </div>
              </div>
            )}
          </div>

          <AdminNumberInput
            label="Minimum Order Quantity"
            placeholder="1"
            min={1}
            value={formData.min_quantity}
            required
            error={errors.min_quantity}
            onChange={(val) => setFormData((prev) => ({ ...prev, min_quantity: typeof val === 'number' ? val : 1 }))}
            helperText="The lowest number of units a customer can purchase in one order."
          />

          <AdminNumberInput
            label="Turnaround Time"
            suffix="Business Days"
            placeholder="5"
            min={1}
            value={formData.turnaround_days}
            required
            error={errors.turnaround_days}
            onChange={(val) => setFormData((prev) => ({ ...prev, turnaround_days: typeof val === 'number' ? val : 5 }))}
            helperText="Standard production lead time required before dispatch."
          />
        </FormGrid>

        <div className="border-t border-gray-100 pt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <AdminSwitch
            label="Allow Online Custom Design"
            description="Enables the interactive Fabric.js canvas & 3D previewer for this product."
            checked={formData.allow_custom_design}
            onChange={(val) => setFormData((prev) => ({ ...prev, allow_custom_design: val }))}
          />

          <AdminSwitch
            label="Allow Customer File Upload"
            description="Allows customers to upload print-ready PDF, PSD, or AI files with preflight checks."
            checked={formData.allow_customer_upload}
            onChange={(val) => setFormData((prev) => ({ ...prev, allow_customer_upload: val }))}
          />

          <AdminSwitch
            label="Product Active / Published"
            description="Controls whether this product is visible in customer catalog searches."
            checked={formData.is_active}
            onChange={(val) =>
              setFormData((prev) => ({
                ...prev,
                is_active: val,
                status: val ? 'published' : 'draft',
              }))
            }
          />

          <AdminSwitch
            label="Featured Product Badge"
            description="Showcases this item on homepage hero sections and popular categories."
            checked={formData.is_featured}
            onChange={(val) => setFormData((prev) => ({ ...prev, is_featured: val }))}
          />
        </div>
      </div>
    </FormSection>
  );
};

export default ProductConfiguration;
