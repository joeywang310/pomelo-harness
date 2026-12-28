export const stageSize = 32
export const profiles = {
  quick: { label:"快速", maxSteps:12, review:false, continuous:false },
  standard: { label:"标准", maxSteps:32, review:false, continuous:false },
  deep: { label:"深入", maxSteps:80, review:false, continuous:false },
  continuous: { label:"持续", maxSteps:128, review:false, continuous:true }
} as const
