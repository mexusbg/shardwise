export { ISSUES_URL, README_URL } from '@shared/links'

/** Opens a web page in the browser: the main process passes http(s) links on and opens nothing in the app itself. */
export const openInBrowser = (url: string): void => void window.open(url, '_blank', 'noreferrer')
