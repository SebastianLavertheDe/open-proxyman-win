import type { AppSettings } from './protocol'
export function normalizePanels(input: AppSettings['panels']): NonNullable<AppSettings['panels']> {
 const value=input ?? {} as NonNullable<AppSettings['panels']>
 const size=(value:unknown,fallback:number,min:number,max:number):number => typeof value==='number' && Number.isFinite(value)?Math.max(min,Math.min(max,value)):fallback
 const bottom=value.bottom===true
 return {left:value.left!==false,bottom,right:!bottom && value.right!==false,split:value.split===true,sidebarWidth:size(value.sidebarWidth,240,160,420),detailWidth:size(value.detailWidth,400,260,1600),detailHeight:size(value.detailHeight,280,120,1200)}
}
