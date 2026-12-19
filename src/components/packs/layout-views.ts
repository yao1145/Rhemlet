import { AccordionView, AlertView, AnchorView, BadgeView, CardView, DisclosureView,
  ElseView, GridView, IfView, JumpView, PanelView, SectionView, StepsView, StepView, TabsView, TabView,
  TextView, TooltipView, ValidationView } from '../layout/layout';
import { GalleryView, GalleryItemView } from '../gallery/gallery';

export const layoutViews = Object.freeze({
  jump: JumpView, anchor: AnchorView, text: TextView, section: SectionView, panel: PanelView,
  card: CardView, grid: GridView, tabs: TabsView, tab: TabView,
  steps: StepsView, step: StepView, accordion: AccordionView, disclosure: DisclosureView,
  if: IfView, else: ElseView, alert: AlertView, badge: BadgeView, tooltip: TooltipView, validation: ValidationView,
  gallery: GalleryView, 'gallery-item': GalleryItemView,
});
