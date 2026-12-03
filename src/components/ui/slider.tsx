import * as React from "react"

type SliderProps = Omit<React.ComponentProps<"input">, "type" | "value" | "min" | "max"> & {
  value: number
  min?: number
  max?: number
}

// A native range input keeps keyboard, pointer, and screen reader support.
// Chromium cannot style the played part of the track on its own, so --fill
// carries it to the track gradient in index.css.
function Slider({ style, value, min = 0, max = 1, ...props }: SliderProps) {
  const fill = max > min ? Math.min(100, Math.max(0, (value - min) / (max - min) * 100)) : 0
  return (
    <input
      type="range"
      data-slot="slider"
      value={value}
      min={min}
      max={max}
      style={{ ...style, "--fill": `${fill}%` } as React.CSSProperties}
      {...props}
    />
  )
}

export { Slider }
