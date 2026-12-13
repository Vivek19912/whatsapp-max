'use client';

import { useParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { MyLeadsList } from '@/components/plus-workspace/my-leads-list';
import { myLeadsCategoryFromSlug } from '@/lib/plus-workspace/my-leads';

export default function MyLeadsCategoryPage() {
  const params = useParams<{ category?: string | string[] }>();
  const raw = Array.isArray(params?.category) ? params.category[0] : params?.category;
  const category = myLeadsCategoryFromSlug(typeof raw === 'string' ? raw : null);

  if (!category) {
    return (
      <div className="mx-auto max-w-2xl space-y-4 py-12 text-center">
        <h1 className="text-xl font-semibold">Category not found</h1>
        <p className="text-sm text-muted-foreground">Use New, Follow-up, or Not Connected.</p>
        <Button variant="outline" size="sm" onClick={() => { window.location.href = '/plus-workspace/my-leads'; }}>
          Back to My Leads
        </Button>
      </div>
    );
  }

  return <MyLeadsList category={category} />;
}
