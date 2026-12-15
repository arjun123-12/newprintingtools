'use client';

import React, { useState } from 'react';
import { FormSection, FormGrid, AdminNumberInput, AdminSwitch } from '@/components/admin/shared';
import { FormErrors, ProductFormData } from './types';

type Packaging = NonNullable<ProductFormData['packaging']>;
type Props = {
  formData: ProductFormData;
  setFormData: React.Dispatch<React.SetStateAction<ProductFormData>>;
  errors: FormErrors;
};

export function ProductShipping({ formData, setFormData, errors }: Props) {
  const pack = formData.packaging;
  const [sample, setSample] = useState<number | ''>(formData.min_quantity || 1);
  const update = (patch: Partial<Packaging>) => setFormData(prev => ({
    ...prev, packaging: prev.packaging && { ...prev.packaging, ...patch },
  }));
  const input = (key: Exclude<keyof Packaging, 'mode'>, label: string, suffix: string, example: string) => (
    <AdminNumberInput id={'package-' + key} label={label} suffix={suffix} placeholder={example}
      min={key === 'empty_g' ? 0 : key === 'capacity' ? 1 : 0.001} step={key === 'capacity' ? 1 : 0.001}
      value={pack?.[key] ?? ''} error={errors['packaging.' + key]} onChange={value => update({ [key]: value })} />
  );
  const grams = pack?.mode === 'gsm'
    ? Number(formData.width_mm) * Number(formData.height_mm) * Number(pack.gsm) / 1e6
    : Number(pack?.unit_g);
  const capacity = grams > 0 && pack
    ? Math.min(Number(pack.capacity), Math.floor((22000 - Number(pack.empty_g)) / grams)) : 0;
  const boxes = capacity > 0 ? Math.ceil(Number(sample) / capacity) : 0;
  return (
    <FormSection title="Shipping & Packaging" description="Set the outer box size and the number of finished items that fit inside.">
      <div className="space-y-5">
        <AdminSwitch label="Use product packaging" checked={!!pack}
          description="Leave off to keep existing shipping estimates."
          onChange={enabled => setFormData(prev => ({ ...prev, packaging: enabled ? {
            mode: prev.printing_pricing?.gsm_options?.length ? 'gsm' : 'manual',
            length: '', width: '', height: '', empty_g: '', capacity: '', unit_g: '', gsm: '',
          } : null }))} />
        {pack && <>
          <fieldset>
            <legend className="mb-2 text-xs font-semibold text-gray-700">Weight calculation</legend>
            <div className="flex flex-wrap gap-5 text-sm">
              {(['gsm', 'manual'] as const).map(mode => (
                <label key={mode} className="flex cursor-pointer items-center gap-2">
                  <input type="radio" name="parcel-mode" checked={pack.mode === mode} onChange={() => update({ mode })} />
                  {mode === 'gsm' ? 'Auto · Paper GSM' : 'Manual · Unit weight'}
                </label>
              ))}
            </div>
          </fieldset>
          {pack.mode === 'gsm' && <p className="text-xs text-slate-600">
            One sheet per item, using the finished size ({formData.width_mm || '—'} × {formData.height_mm || '—'} mm).
            Selected paper stock overrides the default GSM.
          </p>}
          <FormGrid cols={3} gap="md">
            {pack.mode === 'gsm' ? input('gsm', 'Default paper weight', 'GSM', '350') : input('unit_g', 'Weight per item', 'g', '320')}
            {input('empty_g', 'Empty box incl. packing', 'g', '100')}
            {input('capacity', 'Max items per box', 'items', '1000')}
            {input('length', 'Box length', 'cm', '20')}
            {input('width', 'Box width', 'cm', '12')}
            {input('height', 'Box height', 'cm', '8')}
          </FormGrid>
          {errors.packaging && <p role="alert" className="text-sm text-red-600">{errors.packaging}</p>}
          <div className="rounded-xl border border-blue-100 bg-blue-50 p-4">
            <FormGrid cols={2} gap="md">
              <AdminNumberInput label="Preview quantity" min={1} step={1} value={sample} onChange={setSample} />
              <div aria-live="polite" className="self-center text-sm text-blue-950">
                {boxes > 0 && pack.empty_g !== '' && Number.isInteger(sample)
                  ? <><strong>{boxes} {boxes === 1 ? 'box' : 'boxes'} · {((grams * Number(sample) + boxes * Number(pack.empty_g)) / 1000).toFixed(3)} kg total</strong>
                    <p className="mt-1 text-xs">{grams.toFixed(3)} g per item · Up to {capacity} per box including the 22 kg limit</p></>
                  : 'Enter weights, capacity and a quantity to preview the shipment.'}
              </div>
            </FormGrid>
          </div>
        </>}
      </div>
    </FormSection>
  );
}

export default ProductShipping;
