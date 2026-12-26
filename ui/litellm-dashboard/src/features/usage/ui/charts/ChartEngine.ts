import { use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { CustomChart, PieChart } from "echarts/charts";
import { TooltipComponent } from "echarts/components";

use([SVGRenderer, CustomChart, PieChart, TooltipComponent]);
export { default } from "vue-echarts";
