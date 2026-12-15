<?php

namespace App\Services\Shipping;

final class ParcelPlan
{
    /** Group identical full boxes and the last partial box without expanding large runs. */
    public static function split(array $items): array
    {
        $legacy = $groups = $boxes = [];
        foreach ($items as $item) {
            $parcel = $item['parcel'] ?? [];
            if (!isset($parcel['capacity'])) {
                $legacy[] = $item;
                continue;
            }
            $key = json_encode([$item['product_id'] ?? null, $parcel]);
            $groups[$key]['parcel'] = $parcel;
            $groups[$key]['qty'] = ($groups[$key]['qty'] ?? 0) + (int) $item['quantity'];
        }
        foreach ($groups as ['parcel' => $parcel, 'qty' => $qty]) {
            $unit = $parcel['weight'] * 1000;
            $capacity = $unit > 0 ? min($parcel['capacity'], (int) floor((22000 - $parcel['empty_g']) / $unit)) : 0;
            if ($capacity < 1 || $qty < 1) {
                return [null, $legacy];
            }
            foreach ([[$capacity, intdiv($qty, $capacity)], [$qty % $capacity, 1]] as [$units, $count]) {
                if (!$units || !$count) continue;
                $boxes[] = [
                    'length' => ceil($parcel['length']), 'width' => ceil($parcel['width']),
                    'height' => ceil($parcel['height']),
                    'weight' => ceil(round($units * $unit + $parcel['empty_g'], 8)) / 1000,
                    'quantity' => $count, 'estimated' => $parcel['estimated'],
                ];
            }
        }
        return [$boxes, $legacy];
    }
}
