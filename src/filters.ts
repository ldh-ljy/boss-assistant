import type { Config, FilterIssue, Job } from './types.js';

export function activityIssue(activity: string | undefined, maxDays: number) {
  if (!maxDays || !activity) return '';
  const value = activity.normalize('NFKC').replace(/\s+/g, '');
  const match = value.match(/(\d+|一|两|二|三|半)(?:个)?(天|日|周|星期|月|年)(?:之?前|(?:以上|内)?未(?:活跃|登录|在线))/);
  const amounts: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 半: 0.5 };
  const units: Record<string, number> = { 天: 1, 日: 1, 周: 7, 星期: 7, 月: 30, 年: 365 };
  const days = match ? (amounts[match[1]] ?? Number(match[1])) * units[match[2]] : /不活跃|长期未(?:登录|活跃|在线)/.test(value) ? Infinity : 0;
  return days >= maxDays ? `招聘者近期不活跃（${activity}，过滤 ${maxDays} 天及以上）` : '';
}

export function districtName(value: string) {
  const term = value.normalize('NFKC').replace(/\s+/g, '');
  return /[区县市旗]$/.test(term) ? term : `${term}区`;
}

export function matchesDistrict(job: Pick<Job, 'location' | 'workAddress'>, term: string) {
  const address = (job.workAddress || job.location || '').normalize('NFKC').replace(/\s+/g, '');
  const city = (job.location || '').normalize('NFKC').trim().split(/[·•\s]/, 1)[0].replace(/市$/, '');
  const cityIndex = city && !/[区县旗]$/.test(city) ? address.indexOf(city) : -1;
  const afterCity = cityIndex < 0 ? '' : address.slice(cityIndex + city.length).replace(/^[市·•,，-]+/, '');
  return address.startsWith(term) || afterCity.startsWith(term);
}

export function districtIssue(job: Pick<Job, 'location' | 'workAddress'>, districts: string[]) {
  const terms = districts.map(districtName);
  if (!terms.length || terms.some(term => matchesDistrict(job, term))) return '';
  const address = (job.workAddress || job.location || '').normalize('NFKC').replace(/\s+/g, '');
  return `工作地址未匹配 ${terms.join('、')}（${address || '未读取到地址'}）`;
}

export function salaryIssues(salary: string, config: Pick<Config, 'minSalaryK' | 'maxSalaryK'>): FilterIssue[] {
  const { minSalaryK, maxSalaryK } = config;
  if (!minSalaryK && !maxSalaryK) return [];
  const value = salary.normalize('NFKC').trim();
  const match = value.match(/^(?:月薪\s*)?(?:(\d+(?:\.\d+)?)\s*(k|万元?|元)?\s*[-–—~至到]\s*)?(\d+(?:\.\d+)?)\s*(k|万元?|元(?=\s*\/\s*月))(?:\s*(?:\/\s*月|每月))?(?:\s*·\s*\d+\s*薪)?$/i);
  const unknown = { rule: '薪资无法核实', detail: '岗位未标注明确的月薪区间，无法核实是否在设定范围内' };
  if (!match) {
    return [unknown];
  }
  const toK = (number: string, unit: string) => Number(number) * (unit.startsWith('万') ? 10 : unit === '元' ? 0.001 : 1);
  const lower = toK(match[1] || match[3], match[2] || match[4]);
  const upper = toK(match[3], match[4]);
  if (lower > upper) return [unknown];
  const issues: FilterIssue[] = [];
  if (minSalaryK && lower < minSalaryK) {
    issues.push({ rule: '低于薪资下限', detail: `岗位标注薪资下限 ${lower}K，低于要求的 ${minSalaryK}K` });
  }
  if (maxSalaryK && upper > maxSalaryK) {
    issues.push({ rule: '超过薪资上限', detail: `岗位标注薪资 ${upper}K，超过要求的 ${maxSalaryK}K` });
  }
  return issues;
}

export function filterDecisions(job: Job, config: Config): FilterIssue[] {
  const value = `${job.company}\n${job.title}\n${job.description}`.toLocaleLowerCase();
  const reasons: FilterIssue[] = [];
  const activity = activityIssue(job.recruiterActivity, config.maxInactiveDays);
  if (activity) reasons.push({ rule: 'HR 不活跃', detail: activity });
  const normalize = (text: string) => text.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '').toLocaleLowerCase();
  const jd = normalize(job.description);
  const jdHits = config.jdExcludes.filter(word => normalize(word) && jd.includes(normalize(word)));
  if (jdHits.length) reasons.push({ rule: 'JD 排除词', detail: `JD 命中排除词：${jdHits.join('、')}` });
  const excluded = config.excludes.find(word => word.trim() && value.includes(word.trim().toLocaleLowerCase()));
  if (excluded) reasons.push({ rule: '通用排除词', detail: `命中排除词：${excluded}` });
  const keywords = config.keywords.filter(word => word.trim());
  if (keywords.length && !keywords.some(word => normalize(`${job.title}\n${job.description}`).includes(normalize(word)))) {
    reasons.push({ rule: '未命中目标关键词', detail: '岗位未命中目标关键词' });
  }
  const cities = config.cities.filter(word => word.trim());
  const cityAddress = job.location || job.workAddress || '';
  if (cities.length && !cities.some(city => cityAddress.includes(city.trim().replace(/市$/, '')))) {
    reasons.push({ rule: '城市不匹配', detail: cityAddress ? `工作地点不符合要求：${cityAddress}` : '未读取到工作地点，无法核实城市条件' });
  }
  const district = districtIssue(job, config.districts);
  if (district) reasons.push({ rule: '区县不匹配', detail: district });
  return [...reasons, ...salaryIssues(job.salary, config)];
}

export function filterIssues(job: Job, config: Config): string[] {
  return filterDecisions(job, config).map(issue => issue.detail);
}
