'use client'

import { useEffect, useMemo, useState } from 'react'
import { experimental_useSearch as useSearch } from 'fumadocs-core/search/client'
import {
  SearchDialog, SearchDialogClose, SearchDialogContent, SearchDialogFooter, SearchDialogHeader,
  SearchDialogIcon, SearchDialogInput, SearchDialogList, SearchDialogListItem, SearchDialogOverlay,
  TagsList, TagsListItem, type SharedProps,
} from 'fumadocs-ui/components/dialog/search'
import { RefreshCw, X } from 'lucide-react'
import { config } from '@/config'
import { createPgSearch } from '../lib/search/client.ts'

export default function DocsSearchDialog(props: SharedProps) {
  const [tag, setTag] = useState(config.search.defaultSearchTag)
  const [retry, setRetry] = useState(0)
  // Recreate the runner when the retry counter changes, `useSearch` searches
  // again whenever its `run` function changes.
  const run = useMemo(
    () => createPgSearch({ tag, enabled: props.open }),
    [tag, props.open, retry],
  )
  const { search, onSearchChange, isLoading, data, error } = useSearch(run, { delayMs: 200 })
  useEffect(() => () => run.cancel(), [run])
  const short = Array.from(search.trim()).length < 2
  const visibleError = error?.name === 'AbortError' ? undefined : error
  const message = '搜索暂不可用，请稍后重试。'

  // `error` stays out of SearchDialog on purpose: the dialog would render its
  // own English error banner, while the Chinese banner below covers it.
  return (
    <SearchDialog {...props} search={search} onSearchChange={(value) => { run.cancel(); onSearchChange(value) }}
      isLoading={!short && isLoading} data={data}>
      <SearchDialogOverlay />
      <SearchDialogContent className="max-h-[calc(100dvh-2rem)] flex flex-col">
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput maxLength={256} placeholder="搜索" />
          <SearchDialogClose title="关闭搜索"><X className="size-4" /></SearchDialogClose>
        </SearchDialogHeader>
        {!short && isLoading && <div role="status" className="py-8 text-center text-sm text-fd-muted-foreground">搜索中...</div>}
        {!short && !isLoading && visibleError && <div role="alert" className="flex items-center justify-center gap-2 px-4 py-8 text-sm text-fd-muted-foreground">
          <span>{message}</span>
          <button type="button" aria-label="重试" title="重试" className="size-8 shrink-0 rounded-md p-2 hover:bg-fd-accent"
            onClick={() => setRetry((value) => value + 1)}><RefreshCw className="size-4" /></button>
        </div>}
        <SearchDialogList className="min-h-0 overflow-y-auto" items={short || isLoading || visibleError ? null : data?.items}
          Empty={() => <div role="status" className="py-8 text-center text-sm text-fd-muted-foreground">没有找到结果</div>}
          Item={({ item, onClick }) => <SearchDialogListItem item={item} onClick={onClick} className="[&>div:first-child]:flex-wrap [&_*]:break-words" />} />
        <SearchDialogFooter className="shrink-0">
          <TagsList tag={tag} onTagChange={setTag} allowClear aria-label="搜索范围">
            {config.search.tags.map((item) => <TagsListItem key={item.value} value={item.value} tabIndex={0} aria-pressed={tag === item.value}>{item.name}</TagsListItem>)}
          </TagsList>
        </SearchDialogFooter>
      </SearchDialogContent>
    </SearchDialog>
  )
}
