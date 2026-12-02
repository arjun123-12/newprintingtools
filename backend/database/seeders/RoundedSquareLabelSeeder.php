<?php

namespace Database\Seeders;

use App\Models\Category;
use Illuminate\Database\Seeder;

class RoundedSquareLabelSeeder extends Seeder
{
    public function run(ProductCatalogSeeder $catalog): void
    {
        $category = Category::firstOrCreate(
            ['slug' => 'stickers-labels'],
            ['name' => 'Stickers & Labels', 'is_active' => true],
        );

        $catalog->seedRoundedSquareLabels($category);
    }
}
