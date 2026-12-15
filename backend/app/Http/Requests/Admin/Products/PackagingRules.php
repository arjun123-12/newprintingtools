<?php

namespace App\Http\Requests\Admin\Products;

final class PackagingRules
{
    public static function rules(): array
    {
        return [
            'packaging' => 'nullable|array:mode,unit_g,gsm,length,width,height,empty_g,capacity|min:1',
            'packaging.mode' => 'required_with:packaging|in:gsm,manual',
            'packaging.unit_g' => 'required_if:packaging.mode,manual|nullable|numeric|gt:0|max:22000',
            'packaging.gsm' => 'required_if:packaging.mode,gsm|nullable|numeric|gt:0|max:5000',
            'packaging.length' => 'required_with:packaging|numeric|gt:0|max:105',
            'packaging.width' => 'required_with:packaging|numeric|gt:0|max:105',
            'packaging.height' => 'required_with:packaging|numeric|gt:0|max:105',
            'packaging.empty_g' => 'required_with:packaging|numeric|min:0|lt:22000',
            'packaging.capacity' => 'required_with:packaging|integer|min:1|max:10000000',
        ];
    }
}
