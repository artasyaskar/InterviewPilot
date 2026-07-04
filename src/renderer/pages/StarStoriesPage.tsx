import React, { useState, useEffect } from 'react';
import type { Profile, StarStory } from '../../shared/types';

const RECOMMENDED_TAGS = [
  'Leadership',
  'Problem Solving',
  'Conflict Resolution',
  'Teamwork',
  'Failure',
  'Technical Challenge',
  'Communication',
  'Adaptability',
  'Self-Learning',
];

export default function StarStoriesPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [editingStory, setEditingStory] = useState<StarStory | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    loadProfile();
  }, []);

  const loadProfile = async () => {
    try {
      const p = await window.electronAPI.getProfile();
      setProfile(p);
    } catch (err) {
      console.error('Failed to load profile:', err);
    }
  };

  const showToast = (msg: string) => {
    setSaveMessage(msg);
    setTimeout(() => setSaveMessage(''), 3000);
  };

  const handleEditClick = (story: StarStory) => {
    setEditingStory({ ...story });
    setIsEditing(true);
  };

  const handleAddClick = () => {
    setEditingStory({
      id: `star_${Date.now()}`,
      situation: '',
      task: '',
      action: '',
      result: '',
      reflection: '',
      tags: [],
    });
    setIsEditing(true);
  };

  const toggleTag = (tag: string) => {
    if (!editingStory) return;
    const currentTags = [...editingStory.tags];
    const idx = currentTags.indexOf(tag);
    if (idx === -1) {
      currentTags.push(tag);
    } else {
      currentTags.splice(idx, 1);
    }
    setEditingStory({ ...editingStory, tags: currentTags });
  };

  const handleSave = async () => {
    if (!profile || !editingStory) return;
    if (!editingStory.situation.trim() || !editingStory.action.trim()) {
      showToast('Please fill out at least Situation and Action fields.');
      return;
    }

    setSaving(true);
    try {
      const updatedStories = profile.starStories ? [...profile.starStories] : [];
      const idx = updatedStories.findIndex((s) => s.id === editingStory.id);

      if (idx === -1) {
        updatedStories.push(editingStory);
      } else {
        updatedStories[idx] = editingStory;
      }

      const updatedProfile = { ...profile, starStories: updatedStories };
      const res = await window.electronAPI.saveProfile(updatedProfile);
      if (res.success) {
        setProfile(updatedProfile);
        setIsEditing(false);
        setEditingStory(null);
        showToast('STAR Story saved!');
      } else {
        showToast('Failed to save story');
      }
    } catch {
      showToast('Error saving story');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!profile || !window.confirm('Are you sure you want to delete this STAR story?')) return;
    try {
      const updatedStories = (profile.starStories || []).filter((s) => s.id !== id);
      const updatedProfile = { ...profile, starStories: updatedStories };
      const res = await window.electronAPI.saveProfile(updatedProfile);
      if (res.success) {
        setProfile(updatedProfile);
        showToast('Story deleted');
      }
    } catch {
      showToast('Error deleting story');
    }
  };

  if (!profile) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0a0a12]">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl p-8 bg-[#0a0a12] text-slate-100 min-h-screen">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-100">STAR Stories Vault</h1>
          <p className="text-xs text-slate-400">
            Structure your behavioral stories using Situation, Task, Action, and Result. Retrieved automatically for behavioral questions.
          </p>
        </div>
        {!isEditing && (
          <button onClick={handleAddClick} className="btn-primary px-4 py-2 text-xs font-semibold">
            + Add Story
          </button>
        )}
      </div>

      {saveMessage && (
        <div className="mb-4 animate-fade-in rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-300">
          {saveMessage}
        </div>
      )}

      {isEditing && editingStory ? (
        /* Form View */
        <div className="animate-fade-in space-y-6 rounded-xl border border-surface-300/50 bg-surface-50/30 p-6 glass-card">
          <h2 className="text-lg font-semibold text-slate-200">Behavioral Story Builder</h2>

          {/* Tags */}
          <div>
            <label className="mb-2 block text-xs font-medium text-slate-400">Story Tags / Competencies</label>
            <div className="flex flex-wrap gap-1.5">
              {RECOMMENDED_TAGS.map((tag) => {
                const isSelected = editingStory.tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => toggleTag(tag)}
                    className={`rounded px-2.5 py-1 text-xs transition-all border ${
                      isSelected
                        ? 'bg-accent/20 border-accent text-accent-light'
                        : 'bg-surface-100 border-surface-300 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Situation (S)</label>
              <textarea
                value={editingStory.situation}
                onChange={(e) => setEditingStory({ ...editingStory, situation: e.target.value })}
                className="input-field h-20 text-xs"
                placeholder="What was the context? (e.g. In my autonomous self-balancing robot project, the robot would shake violently...)"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Task (T)</label>
              <textarea
                value={editingStory.task}
                onChange={(e) => setEditingStory({ ...editingStory, task: e.target.value })}
                className="input-field h-16 text-xs"
                placeholder="What was your goal or responsibility? (e.g. My goal was to tune the system parameters to keep the wheels stable...)"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Action (A)</label>
              <textarea
                value={editingStory.action}
                onChange={(e) => setEditingStory({ ...editingStory, action: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="What did you do? Describe your specific execution steps. (e.g. I imported data to MATLAB, designed a lead-lag controller...)"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Result (R)</label>
              <textarea
                value={editingStory.result}
                onChange={(e) => setEditingStory({ ...editingStory, result: e.target.value })}
                className="input-field h-20 text-xs"
                placeholder="What was the outcome? Use metrics or concrete feedback. (e.g. The oscillations reduced by 90% and the robot stayed balanced...)"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Reflection</label>
              <textarea
                value={editingStory.reflection}
                onChange={(e) => setEditingStory({ ...editingStory, reflection: e.target.value })}
                className="input-field h-20 text-xs"
                placeholder="What did this experience teach you? (e.g. I learned the limitations of classical PID when faced with high inertia...)"
              />
            </div>
          </div>

          <div className="flex gap-4 pt-4 justify-end">
            <button
              onClick={() => {
                setIsEditing(false);
                setEditingStory(null);
              }}
              className="px-4 py-2 border border-surface-300 bg-surface-100 hover:bg-surface-200 text-slate-300 rounded-xl font-medium text-xs transition-all"
            >
              Cancel
            </button>
            <button onClick={handleSave} disabled={saving} className="btn-primary px-5 py-2 text-xs font-semibold">
              {saving ? 'Saving...' : 'Save STAR Story'}
            </button>
          </div>
        </div>
      ) : (
        /* List View */
        <div className="grid grid-cols-1 gap-4">
          {(profile.starStories || []).map((story, i) => (
            <div
              key={story.id || i}
              className="rounded-xl border border-surface-300/50 bg-surface-50/20 p-5 flex flex-col justify-between items-start gap-4 hover:border-accent/30 transition-all"
            >
              <div className="space-y-2 w-full">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-semibold text-slate-200 text-sm">Behavioral Story #{i + 1}</h3>
                  <div className="flex flex-wrap gap-1">
                    {story.tags.map((t) => (
                      <span key={t} className="bg-accent/10 border border-accent/20 text-accent-light text-[9px] font-medium rounded px-1.5 py-0.5">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs pt-1">
                  <div className="bg-surface-100/30 p-3 rounded-lg border border-surface-300/20">
                    <span className="font-semibold text-slate-300 block mb-1">Situation & Task</span>
                    <p className="text-slate-400 leading-relaxed truncate-3-lines">{story.situation} {story.task}</p>
                  </div>
                  <div className="bg-surface-100/30 p-3 rounded-lg border border-surface-300/20">
                    <span className="font-semibold text-slate-300 block mb-1">Action & Result</span>
                    <p className="text-slate-400 leading-relaxed truncate-3-lines">{story.action} {story.result}</p>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 self-end pt-2">
                <button
                  onClick={() => handleEditClick(story)}
                  className="px-3 py-1.5 text-xs font-medium border border-surface-300 bg-surface-100 hover:bg-surface-200 text-slate-300 rounded-lg transition-all"
                >
                  Edit Story
                </button>
                <button
                  onClick={() => handleDelete(story.id)}
                  className="px-3 py-1.5 text-xs font-medium border border-red-500/30 bg-red-500/5 hover:bg-red-500/10 text-red-300 rounded-lg transition-all"
                >
                  Delete
                </button>
              </div>
            </div>
          ))}

          {(!profile.starStories || profile.starStories.length === 0) && (
            <div className="text-center py-12 rounded-xl border border-dashed border-surface-300 bg-surface-50/10">
              <p className="text-slate-400 text-sm">No STAR stories loaded in your vault yet.</p>
              <p className="text-slate-500 text-xs mt-1">Add stories above to help the AI answer behavioral questions with real stories.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
