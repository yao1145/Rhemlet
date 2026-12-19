import { CheckboxView, ChoicesView, ChecklistView, CounterView, DateView, InputView, MultiSelectView,
  NumberView, ProgressView, QuizView, RadioGroupView, RangeSliderView, SelectView, SliderView,
  TextareaView, TimerView, ToggleView } from '../controls/controls';
import { CoordinateView } from '../plot/coordinate';
import { OptionView } from '../layout/structural-views';

export const controlsViews = Object.freeze({
  input: InputView, textarea: TextareaView, number: NumberView, slider: SliderView,
  'range-slider': RangeSliderView, coordinate: CoordinateView, toggle: ToggleView, checkbox: CheckboxView,
  date: DateView, select: SelectView, choices: ChoicesView, 'radio-group': RadioGroupView,
  'multi-select': MultiSelectView, option: OptionView, progress: ProgressView, timer: TimerView,
  quiz: QuizView, counter: CounterView, checklist: ChecklistView,
});
