import { useHydrated } from '@tanstack/react-router'
import { formatDate, UTC_TIMESTAMP_FORMAT } from '@/lib/format'

/**
 * Format a time in the browser's locale and time zone once the page has
 * hydrated, and in UTC before that. The server cannot know the visitor's
 * time zone, so rendering local time there would not match the browser.
 *
 * @see https://tanstack.com/router/latest/docs/api/router/useHydratedHook
 */
export function useLocalTime() {
  const hydrated = useHydrated()
  return (time: Date) =>
    hydrated
      ? formatDate(time)
      : `${formatDate(time, UTC_TIMESTAMP_FORMAT)} UTC`
}

/**
 * A time shown with {@link useLocalTime}.
 *
 * @param props.time - Time to show, such as `new Date(iso)` for a filecoin-api ISO 8601 time.
 */
export function LocalTime(props: { time: Date }) {
  const format = useLocalTime()
  return <>{format(props.time)}</>
}
