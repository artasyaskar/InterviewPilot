/**
 * InterviewPilot — Target Job Page
 *
 * Allows the candidate to paste the details of the job they are currently
 * interviewing for. This context is injected into the AI system prompt
 * so answers are tailored directly to the company's requirements.
 */

import React, { useState, useEffect } from 'react';
import type { Profile, TargetJob } from '../../shared/types';

export default function TargetJobPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Form state
  const [title, setTitle] = useState('');
  const [company, setCompany] = useState('');
  const [description, setDescription] = useState('');
  const [requirements, setRequirements] = useState('');

  useEffect(() => {
    loadProfile();
  }, []);

  const loadProfile = async () => {
    try {
      const p = await window.electronAPI.getProfile();
      setProfile(p);
      if (p.targetJob) {
        setTitle(p.targetJob.title || '');
        setCompany(p.targetJob.company || '');
        setDescription(p.targetJob.description || '');
        setRequirements(p.targetJob.requirements || '');
      }
    } catch (err) {
      console.error('Failed to load profile:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSave = async () => {
    if (!profile) return;
    setIsSaving(true);
    setSaveMessage(null);

    const targetJob: TargetJob = {
      title: title.trim(),
      company: company.trim(),
      description: description.trim(),
      requirements: requirements.trim(),
    };

    const updatedProfile = { ...profile, targetJob };

    try {
      const result = await window.electronAPI.saveProfile(updatedProfile);
      if (result.success) {
        setProfile(updatedProfile);
        setSaveMessage({ type: 'success', text: 'Target job details saved successfully!' });
        setTimeout(() => setSaveMessage(null), 3000);
      } else {
        throw new Error(result.error || 'Failed to save');
      }
    } catch (err) {
      setSaveMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save target job',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleClear = () => {
    setTitle('');
    setCompany('');
    setDescription('');
    setRequirements('');
  };

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-accent/30 border-t-accent-light" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="border-b border-surface-300/50 bg-surface/60 px-8 py-6 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 21h16.5M4.5 3h15M5.25 3v18m13.5-18v18M9 6.75h1.5m-1.5 3h1.5m-1.5 3h1.5m3-6H15m-1.5 3H15m-1.5 3H15M9 21v-3.375c0-.621.504-1.125 1.125-1.125h3.75c.621 0 1.125.504 1.125 1.125V21" />
            </svg>
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-100">Target Job Details</h1>
            <p className="mt-1 text-sm text-slate-400">
              Provide the context of the job you are interviewing for. The AI Coach will tailor its answers to match these specific requirements.
            </p>
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-8">
        <div className="mx-auto max-w-4xl space-y-6">
          
          <div className="grid grid-cols-2 gap-6">
            {/* Job Title */}
            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-300">Job Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Senior Software Engineer"
                className="input-field w-full"
              />
            </div>

            {/* Company Name */}
            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-300">Company Name</label>
              <input
                type="text"
                value={company}
                onChange={(e) => setCompany(e.target.value)}
                placeholder="e.g. TechCorp Inc."
                className="input-field w-full"
              />
            </div>
          </div>

          {/* Job Description */}
          <div className="space-y-2">
            <label className="text-sm font-medium text-slate-300 flex justify-between">
              <span>Full Job Description</span>
              <span className="text-xs text-slate-500 font-normal">Paste the background data or "About the Role" section</span>
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Paste the full job description here..."
              className="input-field w-full min-h-[200px] resize-y"
            />
          </div>

          {/* Key Requirements */}
          <div className="space-y-2">
            <label className="text-sm font-medium text-slate-300 flex justify-between">
              <span>Key Requirements / Must-Haves</span>
              <span className="text-xs text-slate-500 font-normal">What are they explicitly looking for?</span>
            </label>
            <textarea
              value={requirements}
              onChange={(e) => setRequirements(e.target.value)}
              placeholder="e.g. - 5+ years React experience\n- Strong knowledge of backend APIs\n- Leadership skills..."
              className="input-field w-full min-h-[150px] resize-y"
            />
          </div>

          {/* Actions */}
          <div className="flex items-center justify-between pt-4 border-t border-surface-300/30">
            <button
              onClick={handleClear}
              className="text-sm font-medium text-slate-400 hover:text-red-400 transition-colors px-4 py-2"
            >
              Clear Fields
            </button>

            <div className="flex items-center gap-4">
              {saveMessage && (
                <span className={`text-sm font-medium animate-fade-in ${saveMessage.type === 'success' ? 'text-emerald-400' : 'text-red-400'}`}>
                  {saveMessage.text}
                </span>
              )}
              
              <button
                onClick={handleSave}
                disabled={isSaving || (!title && !company && !description && !requirements)}
                className="btn-primary px-8 py-2.5 font-semibold shadow-lg shadow-accent/20 flex items-center gap-2"
              >
                {isSaving ? (
                  <>
                    <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    Saving...
                  </>
                ) : (
                  <>
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                    Save Target Job Context
                  </>
                )}
              </button>
            </div>
          </div>

        </div>
      </div>
    </div>
  );
}
