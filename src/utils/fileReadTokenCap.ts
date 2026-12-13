const tokenCapBannerByOutput = new WeakMap<object, string>()

/** densable YAu */
export function storeTokenCapBanner(data: object, banner: string): void {
  tokenCapBannerByOutput.set(data, banner)
}

/** densable XAu */
export function getTokenCapBanner(data: object): string | undefined {
  return tokenCapBannerByOutput.get(data)
}
