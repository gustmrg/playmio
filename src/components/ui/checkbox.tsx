import * as React from "react"

type CheckboxProps = Omit<React.ComponentProps<"input">, "type" | "ref"> & { indeterminate?: boolean }

// `indeterminate` exists only as a DOM property, so it is set through a ref.
function Checkbox({ indeterminate = false, ...props }: CheckboxProps) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      ref={(element) => { if (element) element.indeterminate = indeterminate }}
      {...props}
    />
  )
}

export { Checkbox }
