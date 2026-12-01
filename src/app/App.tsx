import { useEffect } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { LoginPage } from '@/features/auth/LoginPage';
import { RegisterPage } from '@/features/auth/RegisterPage';
import { AssessmentPage } from '@/features/assessments/AssessmentPage.async';
import { LessonsPage } from '@/features/lessons/LessonsPage';
import { ActiveLessonPage } from '@/features/lessons/ActiveLessonPage';
import { LessonOverviewPage } from '@/features/lessons/LessonOverviewPage';
import { LessonPreviewPage } from '@/features/lessons/LessonPreviewPage';
import { LessonResultPage } from '@/features/lessons/LessonResultPage';
import { MainMenuPage } from '@/features/menu/MainMenuPage';
import { ProfilePage } from '@/features/profile/ProfilePage';
import { ResearcherResultsPage } from '@/features/researcher/ResearcherResultsPage';
import { ResearcherRoute } from '@/features/researcher/ResearcherRoute';
import { ResearcherLayout } from '@/features/researcher/ResearcherLayout';
import { ResearcherDashboardPage } from '@/features/researcher/ResearcherDashboardPage';
import { ResearcherAssessmentsPage } from '@/features/researcher/ResearcherAssessmentsPage';
import { ResearcherLessonsPage } from '@/features/researcher/ResearcherLessonsPage';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { AlmanacPage, AlmanacReviewPlaceholder } from '@/features/word-list/AlmanacPage';
import { WordListPage } from '@/features/word-list/WordListPage';
import { validateProductionConfiguration } from '@/services/supabase.client';
import { useAuthStore } from '@/stores/auth.store';
import { useContentStore } from '@/stores/content.store';
import { AppErrorBoundary } from './AppErrorBoundary';
import { PwaUpdatePrompt } from '@/components/status/PwaUpdatePrompt';
import { AppShell } from './AppShell';
import { AdminRoute } from '@/features/admin/AdminRoute';
import { AdminLayout } from '@/features/admin/AdminLayout';
import { LessonManagementPage } from '@/features/admin/LessonManagementPage';
import { UserManagementPage } from '@/features/admin/UserManagementPage';
import { BackupRestorePage } from '@/features/admin/BackupRestorePage';
import { MathWordListManagementPage } from '@/features/admin/MathWordListManagementPage';
import { NotFoundPage } from './NotFoundPage';
import { LandingPage, PrivacyPage, TermsPage } from './PublicPages';
import { PublicContentManagementPage } from '@/features/public-content/PublicContentManagementPage';
import {
  GuestOnlyRoute,
  ProtectedRoute,
  ResolvedExperienceRoute,
  StudentRoute,
} from './route-guards';

export function App() {
  const initialize = useAuthStore((state) => state.initialize);
  const subscribeToAuthChanges = useAuthStore((state) => state.subscribeToAuthChanges);
  const initializeContent = useContentStore((state) => state.initialize);
  useEffect(() => {
    validateProductionConfiguration();
    const unsubscribe = subscribeToAuthChanges();
    void initialize();
    void initializeContent();
    return unsubscribe;
  }, [initialize, initializeContent, subscribeToAuthChanges]);

  return (
    <AppErrorBoundary>
      <PwaUpdatePrompt />
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/privacy-policy" element={<PrivacyPage />} />
          <Route path="/terms-and-conditions" element={<TermsPage />} />
          <Route
            path="/admin"
            element={
              <ProtectedRoute>
                <AdminRoute>
                  <AdminLayout />
                </AdminRoute>
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/admin/users" replace />} />
            <Route path="users" element={<UserManagementPage />} />
            <Route path="backups" element={<BackupRestorePage />} />
            <Route path="lessons" element={<LessonManagementPage />} />
            <Route path="math-word-list" element={<MathWordListManagementPage />} />
            <Route path="content" element={<PublicContentManagementPage />} />
            <Route path="assessments" element={<Navigate to="/admin/lessons" replace />} />
          </Route>
          <Route
            path="/login"
            element={
              <GuestOnlyRoute>
                <LoginPage />
              </GuestOnlyRoute>
            }
          />
          <Route
            path="/register"
            element={
              <GuestOnlyRoute>
                <RegisterPage />
              </GuestOnlyRoute>
            }
          />
          <Route
            element={
              <ProtectedRoute>
                <ResolvedExperienceRoute>
                  <Outlet />
                </ResolvedExperienceRoute>
              </ProtectedRoute>
            }
          >
            <Route
              element={
                <StudentRoute>
                  <AppShell />
                </StudentRoute>
              }
            >
              <Route path="home" element={<MainMenuPage />} />
              <Route path="assessments/:kind" element={<Navigate to="/lessons" replace />} />
              <Route path="profile" element={<ProfilePage />} />
              <Route path="settings" element={<SettingsPage />} />
              <Route path="lessons" element={<LessonsPage />} />
              <Route path="lessons/almanac" element={<AlmanacPage />} />
              <Route path="lessons/almanac/word-list" element={<WordListPage />} />
              <Route path="lessons/almanac/review" element={<AlmanacReviewPlaceholder />} />
              <Route path="lessons/:lessonId" element={<LessonOverviewPage />} />
              <Route path="lessons/:lessonId/play/:attemptId" element={<ActiveLessonPage />} />
              <Route
                path="lessons/:lessonId/play/:attemptId/assessment/:kind"
                element={<AssessmentPage />}
              />
              <Route path="lessons/:lessonId/result/:attemptId" element={<LessonResultPage />} />
              <Route path="lessons/:lessonId/preview" element={<LessonPreviewPage />} />
            </Route>
            <Route
              path="researcher"
              element={
                <ResearcherRoute>
                  <ResearcherLayout />
                </ResearcherRoute>
              }
            >
              <Route index element={<ResearcherDashboardPage />} />
              <Route path="participants" element={<ResearcherResultsPage />} />
              <Route path="assessments" element={<ResearcherAssessmentsPage />} />
              <Route path="lessons" element={<ResearcherLessonsPage />} />
              <Route path="content" element={<PublicContentManagementPage />} />
              <Route path="reports" element={<Navigate to="/researcher" replace />} />
              <Route path="results" element={<Navigate to="/researcher/participants" replace />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </BrowserRouter>
    </AppErrorBoundary>
  );
}
