<dataset name="visits" key="month" types="number,string,number,number,number">
| month | label | Search | Social | Direct |
| ---: | --- | ---: | ---: | ---: |
| 1 | Jan | 420 | 185 | 100 |
| 2 | Feb | 510 | 265 | 150 |
| 3 | Mar | 470 | 210 | 190 |
| 4 | Apr | 710 | 390 | 220 |
| 5 | May | 630 | 550 | 310 |
| 6 | Jun | 810 | 480 | 250 |
| 7 | Jul | 740 | 830 | 360 |
| 8 | Aug | 580 | 960 | 495 |
| 9 | Sep | 860 | 640 | 370 |
| 10 | Oct | 980 | 530 | 530 |
| 11 | Nov | 790 | 710 | 640 |
| 12 | Dec | 1140 | 880 | 720 |
</dataset>

<computed name="period" value="{{ filter(visits, item['month'] <= months) }}">
<computed name="search" value="{{ sum(map(period, item['Search'])) }}">
<computed name="social" value="{{ sum(map(period, item['Social'])) }}">
<computed name="direct" value="{{ sum(map(period, item['Direct'])) }}">

## Website traffic · {{ formatNumber(search + social + direct, 0, 'en-US') }} visits

<slider bind="months" label="Months since January" min="3" max="12" initial="12">

<grid columns="2">
<card>
<chart kind="area" title="Monthly visits" rows="{{ period }}">
<column label="Month" value="{{ item['label'] }}">
<column label="Search" value="{{ item['Search'] }}">
<column label="Social" value="{{ item['Social'] }}">
<column label="Direct" value="{{ item['Direct'] }}">
</chart>
</card>

<card>
<chart kind="donut" title="Traffic sources">
| Channel | Visits |
| --- | ---: |
| Search | {{ search }} |
| Social | {{ social }} |
| Direct | {{ direct }} |
</chart>
</card>
</grid>
