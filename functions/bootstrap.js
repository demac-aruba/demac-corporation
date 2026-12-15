const core = require("./index");
const officeBookingAuthorityFacade = require("./officeBookingAuthorityFacade");
const fieldOperationsAuthority = require("./fieldOperationsAuthority");
const workOrderApplicationService = require("./workOrderApplicationService");
const wacliGateway = require("./whatsappWacliGateway");
const wacliOutboundMediaUpload = require("./wacliOutboundMediaUpload");
const customerAgentCommunication = require("./demacCustomerAgentAllowlistCommunication");
const appointmentNotifications = require("./appointmentNotifications");
const taskAssignmentNotifications = require("./taskAssignmentNotifications");
const taskReminders = require("./taskReminders");
const taskTrackerApi = require("./taskTrackerApi");
const taskCheckpointApi = require("./taskCheckpointApi");
const taskTrackerAttachments = require("./taskTrackerAttachments");
const { bookingVisitReferences, cleanupBookingReferenceUploads, notifyBookingReferenceUpdate } = require("./bookingVisitReferencesHttp");
const technicianDailySchedules = require("./technicianDailySchedules");
const userManagement = require("./userManagement");
const voiceTranscription = require("./voiceTranscription");
const professionalReports = require("./professionalReportGeneration");
const marketingImageAnalysisCallable = require("./marketingImageAnalysisCallable");
const marketingCampaignStrategy = require("./marketingCampaignStrategyAruba");
const marketingCreativeBuilder = require("./marketingCreativeBuilderV2Compat");
const marketingCreativeRead = require("./marketingCreativeRead");
const router = require("./whatsappCopilotRouter");

// Production customer conversations have one runtime: Customer Runtime V1.
// WhatsApp transport is exported separately through the wacli gateway and the
// canonical Communication Center bridge. Historical Copilot modules are not
// loaded or deployed from bootstrap. Maya's production communication entry
// points are gated by the server-side phone allowlist wrapper.
//
// officeBookingAuthorityFacade deliberately overrides the core export with the
// same public function name. Booking/lifecycle actions still delegate to the
// canonical Office Booking Authority; only appointment communication actions
// are projected per recipient by the dedicated communication authority.
//
// Task Tracker is an independent Operations boundary. Its authenticated APIs and
// private evidence transport are the mutation boundaries. Checkpoint progress,
// creation notifications and reminder workers remain inside Task Tracker and
// enqueue only into the existing WhatsApp outbound authority. None of these
// surfaces import, mutate, or derive work from Scheduling & Dispatch.
module.exports = {
  commercialWorkspace: require('./commercialWorkspaceFunction').commercialWorkspace,
  messageCopySettings: require('./messageCopySettingsFunction').messageCopySettings,
  quickbooksSandbox: require('./quickbooksSandbox').quickbooksSandbox,
  projectAuthority: require('./projectAuthority').projectAuthority,
  ...core,
  ...officeBookingAuthorityFacade,
  ...fieldOperationsAuthority,
  ...workOrderApplicationService,
  ...wacliGateway,
  ...require("./whatsappReconnectControl"),
  ...wacliOutboundMediaUpload,
  ...customerAgentCommunication,
  ...appointmentNotifications,
  ...taskAssignmentNotifications,
  ...taskReminders,
  taskTrackerApi: taskTrackerApi.taskTrackerApi,
  taskCheckpointApi: taskCheckpointApi.taskCheckpointApi,
  ...taskTrackerAttachments,
  bookingVisitReferences, cleanupBookingReferenceUploads, notifyBookingReferenceUpdate,
  ...technicianDailySchedules,
  ...userManagement,
  ...require("./careers"),
  ...voiceTranscription,
  ...professionalReports,
  ...marketingImageAnalysisCallable,
  ...marketingCampaignStrategy,
  ...marketingCreativeBuilder,
  ...marketingCreativeRead,
  whatsappCopilotDraft: router.whatsappCopilotDraft,
};
