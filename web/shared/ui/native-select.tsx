// shadcn/ui's Native Select, copied into the repository. A native <select>,
// not shadcn/ui's Radix Select: on a phone the platform's own picker is the
// one a Listener already knows, and the tests choose an option by setting
// the element's value, as assistive technology does.
import type { ComponentProps } from "react";
import { ChevronDownIcon } from "lucide-react";

import { cn } from "@/shared/lib/utils";

function NativeSelect({
	className,
	wrapperClassName,
	...props
}: ComponentProps<"select"> & { wrapperClassName?: string }) {
	return (
		<div className={cn("relative w-full", wrapperClassName)} data-slot="native-select-wrapper">
			<select
				data-slot="native-select"
				className={cn(
					"h-11 w-full min-w-0 appearance-none rounded-md border border-input bg-background px-3 py-2 pr-9 text-base shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
					className,
				)}
				{...props}
			/>
			<ChevronDownIcon
				aria-hidden="true"
				className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 opacity-50"
			/>
		</div>
	);
}

export { NativeSelect };
