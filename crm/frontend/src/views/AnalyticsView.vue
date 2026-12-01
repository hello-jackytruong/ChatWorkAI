<template>
  <div class="pilot-page">
    <PilotPageHeader title="Phân tích nâng cao" icon="mdi-chart-timeline-variant-shimmer" bar>
      <template #actions>
        <v-text-field
          v-model="dateFrom"
          label="Từ ngày"
          type="date"
          density="compact"
          variant="outlined"
          class="av-date"
          hide-details
        />
        <v-text-field
          v-model="dateTo"
          label="Đến ngày"
          type="date"
          density="compact"
          variant="outlined"
          class="av-date"
          hide-details
        />
        <v-btn color="primary" prepend-icon="mdi-refresh" :loading="loading" @click="fetchAll">Xem</v-btn>
      </template>
    </PilotPageHeader>

    <div class="pilot-scroll-body">
      <v-tabs v-model="tab" class="mb-4" color="primary">
        <v-tab value="overview">Tổng quan</v-tab>
        <v-tab value="funnel">Phễu khách hàng</v-tab>
        <v-tab value="team">Đội nhóm</v-tab>
        <v-tab value="response">Thời gian trả lời</v-tab>
        <v-tab value="builder">Báo cáo tùy chỉnh</v-tab>
      </v-tabs>

      <v-progress-linear v-if="loading" indeterminate color="primary" class="mb-4" />

      <v-window v-model="tab">
        <!-- Overview -->
        <v-window-item value="overview">
          <v-row>
            <v-col cols="12" md="6">
              <ConversionFunnelChart :data="funnel" />
            </v-col>
            <v-col cols="12" md="6">
              <ResponseTimeChart :data="responseTime" />
            </v-col>
            <v-col cols="12">
              <TeamLeaderboard :data="teamPerformance" />
            </v-col>
          </v-row>
        </v-window-item>

        <!-- Funnel -->
        <v-window-item value="funnel">
          <ConversionFunnelChart :data="funnel" />
        </v-window-item>

        <!-- Team -->
        <v-window-item value="team">
          <TeamLeaderboard :data="teamPerformance" />
        </v-window-item>

        <!-- Response Time -->
        <v-window-item value="response">
          <v-row>
            <v-col cols="12">
              <ResponseTimeChart :data="responseTime" />
            </v-col>
            <v-col cols="12" v-if="responseTime?.byUser?.length">
              <v-card class="pilot-card">
                <v-card-title class="text-body-1 font-weight-bold">Thời gian trả lời theo nhân viên</v-card-title>
                <v-card-text>
                  <v-data-table
                    :headers="rtUserHeaders"
                    :items="responseTime.byUser"
                    density="compact"
                    no-data-text="Không có dữ liệu"
                  >
                    <template #item.avgSeconds="{ item }">
                      {{ formatTime(item.avgSeconds) }}
                    </template>
                  </v-data-table>
                </v-card-text>
              </v-card>
            </v-col>
          </v-row>
        </v-window-item>

        <!-- Custom Report Builder -->
        <v-window-item value="builder">
          <ReportBuilder
            :result="customResult"
            :saved-reports="savedReports"
            :loading="loading"
            :date-from="dateFrom"
            :date-to="dateTo"
            @run="runCustomReport"
            @save="onSaveReport"
            @run-saved="onRunSaved"
            @delete-saved="deleteSavedReport"
          />
        </v-window-item>
      </v-window>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import PilotPageHeader from '@/components/ui/PilotPageHeader.vue';
import { useAnalytics } from '@/composables/use-analytics';
import type { ReportConfig, SavedReport } from '@/composables/use-analytics';
import ConversionFunnelChart from '@/components/analytics/ConversionFunnelChart.vue';
import TeamLeaderboard from '@/components/analytics/TeamLeaderboard.vue';
import ResponseTimeChart from '@/components/analytics/ResponseTimeChart.vue';
import ReportBuilder from '@/components/analytics/ReportBuilder.vue';

const {
  funnel, teamPerformance, responseTime, customResult, savedReports,
  loading, dateFrom, dateTo,
  fetchAll, runCustomReport, fetchSavedReports, createSavedReport, deleteSavedReport, runSavedReport,
} = useAnalytics();

const tab = ref('overview');

const rtUserHeaders = [
  { title: 'Họ tên', key: 'fullName' },
  { title: 'TG trả lời TB', key: 'avgSeconds', align: 'end' as const },
];

function formatTime(seconds: number | null): string {
  if (seconds == null) return '—';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m === 0) return `${s} giây`;
  return `${m} phút ${s} giây`;
}

async function onSaveReport(data: { name: string; type: string; config: ReportConfig }) {
  await createSavedReport(data);
}

async function onRunSaved(report: SavedReport) {
  const result = await runSavedReport(report.id);
  if (result) customResult.value = result;
  tab.value = 'builder';
}

onMounted(() => {
  fetchAll();
  fetchSavedReports();
});
</script>

<style scoped>
.av-date { width: 152px; min-width: 136px; }
@media (max-width: 767px) {
  .av-date { flex: 1 1 calc(50% - 6px); width: auto; min-width: 120px; }
}
</style>
