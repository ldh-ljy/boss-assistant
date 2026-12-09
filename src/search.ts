import { readFileSync } from 'node:fs';
import { configSchema, type Config } from './types.js';

// Public city names/codes copied from get_jobs boss_option, not account configuration.
const cities: Record<string, string> = JSON.parse(readFileSync(new URL('./boss-cities.json', import.meta.url), 'utf8'));
export function searchKeywords(input: Pick<Config, 'keywords'>): string[] {
  return [...new Set(input.keywords.map(word => word.trim()).filter(Boolean))];
}

export function searchUrls(input: Config): string[] {
  const config = configSchema.parse(input);
  const keywords = searchKeywords(config);
  if (!keywords.length) throw new Error('请先在设置中填写目标岗位关键词');
  const codes = config.cities.length ? config.cities.map(city => {
    const name = city.trim().replace(/市$/, '');
    const code = cities[name] || cities[city.trim()];
    if (!code) throw new Error(`无法识别城市“${city}”，请填写 BOSS 城市名称`);
    return code;
  }) : ['100010000'];
  return [...new Set(codes)].flatMap(city => keywords.map(query => {
    const url = new URL('https://www.zhipin.com/web/geek/jobs');
    url.searchParams.set('city', city); url.searchParams.set('query', query); return url.href;
  }));
}
