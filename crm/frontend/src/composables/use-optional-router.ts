import { inject } from 'vue';
import { routeLocationKey, routerKey, type LocationQueryRaw } from 'vue-router';

export function useOptionalRouter() {
  const route = inject(routeLocationKey, null);
  const router = inject(routerKey, null);

  function cleanQuery(query?: LocationQueryRaw): LocationQueryRaw {
    return Object.fromEntries(
      Object.entries(query ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ''),
    );
  }

  function currentQuery(extra?: LocationQueryRaw): LocationQueryRaw {
    const base = route ? { ...route.query } : {};
    return cleanQuery({ ...base, ...extra });
  }

  function pickQuery(allowedKeys: string[], extra?: LocationQueryRaw): LocationQueryRaw {
    const base: LocationQueryRaw = {};
    if (route) {
      for (const key of allowedKeys) {
        const val = route.query[key];
        if (typeof val === 'string' && val) base[key] = val;
      }
    }
    return cleanQuery({ ...base, ...extra });
  }

  function push(path: string, query?: LocationQueryRaw) {
    if (!router) return;
    void router.push({ path, query: cleanQuery(query) });
  }

  function replace(path: string, query?: LocationQueryRaw) {
    if (!router) return;
    void router.replace({ path, query: cleanQuery(query) });
  }

  function replaceQuery(extra: LocationQueryRaw, allowedKeys?: string[]) {
    if (!router || !route) return;
    const query = allowedKeys ? pickQuery(allowedKeys, extra) : currentQuery(extra);
    void router.replace({ path: route.path, query });
  }

  return { route, router, push, replace, replaceQuery, currentQuery, pickQuery };
}
