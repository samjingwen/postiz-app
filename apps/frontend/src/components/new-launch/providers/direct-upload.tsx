'use client';
// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import useSWR from 'swr';

function useDirectFormats(id?: string) {
  const fetch = useFetch();
  const url = id ? `/posts/direct-upload/${encodeURIComponent(id)}` : null;
  return useSWR(
    url,
    async (key: string) => {
      const response = await fetch(key);
      return response.ok ? response.json() : [];
    },
    { shouldRetryOnError: false }
  );
}

export function DirectUpload() {
  const { integration } = useIntegration();
  const existing = useExistingData();
  const { watch, setValue, unregister } = useSettings();
  const version = watch('direct_upload');
  const type = watch('post_type');
  const format = type === 'story' ? 'story' : 'reel';
  const saved = !!(existing.integration || existing.group);
  const { data } = useDirectFormats(saved ? undefined : integration?.id);
  const available = Array.isArray(data) && data.includes(format);
  if (saved && version !== undefined) {
    return (
      <p role="status">
        Direct upload. Scheduling requires approval of this exact draft.
      </p>
    );
  }
  if (!available && version === undefined) return null;
  return (
    <div className="my-[16px]">
      <label className="flex items-center gap-[8px] cursor-pointer">
        <input
          type="checkbox"
          className="focus-visible:ring-2 focus-visible:ring-primary"
          checked={version !== undefined}
          onChange={(event) =>
            event.currentTarget.checked
              ? setValue('direct_upload', 'v1', { shouldDirty: true })
              : unregister('direct_upload')
          }
        />
        Upload video directly
      </label>
      <p className="mt-[6px] text-sm">
        {available
          ? 'Save one MP4 for this channel as a draft. Approval is required before scheduling.'
          : 'Direct upload is unavailable for this selection. The draft is on hold.'}
      </p>
    </div>
  );
}
