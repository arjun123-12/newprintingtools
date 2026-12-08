import type { Metadata } from 'next';
import { ProductsCatalogClient, CatalogProductItem } from '@/components/customer/ProductsCatalogClient';
import { fetchPublicProducts } from '@/lib/serverApi';

export const revalidate = 60;

export const metadata: Metadata = {
  title: 'All Print Products | Erry Imprints',
  description: 'Browse custom print products, business cards, flyers, banners, labels, and packaging templates.',
};

export default async function ProductsPage() {
  const initialProducts = (await fetchPublicProducts()) as CatalogProductItem[];

  return <ProductsCatalogClient initialProducts={initialProducts} />;
}
