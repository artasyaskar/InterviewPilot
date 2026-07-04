import React, { useState, useEffect } from 'react';
import type { Profile, ProjectEntry } from '../../shared/types';

export default function ProjectsPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [editingProject, setEditingProject] = useState<ProjectEntry | null>(null);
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

  const handleEditClick = (project: ProjectEntry) => {
    setEditingProject({ ...project });
    setIsEditing(true);
  };

  const handleAddClick = () => {
    setEditingProject({
      name: '',
      description: '',
      problemSolved: '',
      architecture: '',
      technologies: [],
      challenges: '',
      solutions: '',
      lessonsLearned: '',
      futureImprovements: '',
      repoLink: '',
      demoLink: '',
      githubSource: false,
    });
    setIsEditing(true);
  };

  const handleSave = async () => {
    if (!profile || !editingProject || !editingProject.name.trim()) return;
    setSaving(true);
    try {
      const updatedProjects = [...profile.projects];
      const idx = updatedProjects.findIndex(
        (p) => p.name.toLowerCase() === editingProject.name.toLowerCase()
      );

      if (idx === -1) {
        // Adding new manual project
        updatedProjects.push(editingProject);
      } else {
        // Updating existing
        updatedProjects[idx] = editingProject;
      }

      const updatedProfile = { ...profile, projects: updatedProjects };
      const res = await window.electronAPI.saveProfile(updatedProfile);
      if (res.success) {
        setProfile(updatedProfile);
        setIsEditing(false);
        setEditingProject(null);
        showToast('Project saved successfully!');
      } else {
        showToast('Failed to save project');
      }
    } catch {
      showToast('Error saving project');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (projectName: string) => {
    if (!profile || !window.confirm(`Are you sure you want to delete "${projectName}"?`)) return;
    try {
      const updatedProjects = profile.projects.filter(
        (p) => p.name.toLowerCase() !== projectName.toLowerCase()
      );
      const updatedProfile = { ...profile, projects: updatedProjects };
      const res = await window.electronAPI.saveProfile(updatedProfile);
      if (res.success) {
        setProfile(updatedProfile);
        showToast('Project deleted');
      }
    } catch {
      showToast('Error deleting project');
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
          <h1 className="text-2xl font-bold text-slate-100">Projects Manager</h1>
          <p className="text-xs text-slate-400">
            Define architectural and technical details of your projects. These are prioritized in interview suggestions.
          </p>
        </div>
        {!isEditing && (
          <button onClick={handleAddClick} className="btn-primary px-4 py-2 text-xs font-semibold">
            + Add Project
          </button>
        )}
      </div>

      {saveMessage && (
        <div className="mb-4 animate-fade-in rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-300">
          {saveMessage}
        </div>
      )}

      {isEditing && editingProject ? (
        /* Edit/Add Form */
        <div className="animate-fade-in space-y-6 rounded-xl border border-surface-300/50 bg-surface-50/30 p-6 glass-card">
          <h2 className="text-lg font-semibold text-slate-200">
            {editingProject.repoLink && editingProject.githubSource ? 'Edit GitHub Synced Project' : 'Edit Project Details'}
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Project Name</label>
              <input
                type="text"
                value={editingProject.name}
                onChange={(e) => setEditingProject({ ...editingProject, name: e.target.value })}
                className="input-field"
                placeholder="e.g. Autonomous Balancing Robot"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Technologies (comma-separated)</label>
              <input
                type="text"
                value={editingProject.technologies.join(', ')}
                onChange={(e) =>
                  setEditingProject({
                    ...editingProject,
                    technologies: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                  })
                }
                className="input-field"
                placeholder="e.g. ESP32, C++, MATLAB"
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-400">Brief Description</label>
            <textarea
              value={editingProject.description}
              onChange={(e) => setEditingProject({ ...editingProject, description: e.target.value })}
              className="input-field h-20 text-xs"
              placeholder="Provide a 1-2 sentence high-level description."
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 border-t border-surface-300/30 pt-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Problem Solved</label>
              <textarea
                value={editingProject.problemSolved || ''}
                onChange={(e) => setEditingProject({ ...editingProject, problemSolved: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="What pain point or real-world problem does this project address?"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Architecture</label>
              <textarea
                value={editingProject.architecture || ''}
                onChange={(e) => setEditingProject({ ...editingProject, architecture: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="Describe layout: databases, APIs, main system components, algorithms, sensors..."
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Key Technical Challenges</label>
              <textarea
                value={editingProject.challenges || ''}
                onChange={(e) => setEditingProject({ ...editingProject, challenges: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="What was the hardest technical challenge in this project?"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Solutions Implemented</label>
              <textarea
                value={editingProject.solutions || ''}
                onChange={(e) => setEditingProject({ ...editingProject, solutions: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="How did you resolve that challenge? (Include test runs/iterations)"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Lessons Learned</label>
              <textarea
                value={editingProject.lessonsLearned || ''}
                onChange={(e) => setEditingProject({ ...editingProject, lessonsLearned: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="What did this project teach you about control engineering, design, software principles?"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Future Improvements</label>
              <textarea
                value={editingProject.futureImprovements || ''}
                onChange={(e) => setEditingProject({ ...editingProject, futureImprovements: e.target.value })}
                className="input-field h-24 text-xs"
                placeholder="What would you redesign or improve if you started it again today?"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 border-t border-surface-300/30 pt-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Repository Link</label>
              <input
                type="text"
                value={editingProject.repoLink || ''}
                onChange={(e) => setEditingProject({ ...editingProject, repoLink: e.target.value })}
                className="input-field text-xs"
                placeholder="https://github.com/..."
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-400">Live Demo Link</label>
              <input
                type="text"
                value={editingProject.demoLink || ''}
                onChange={(e) => setEditingProject({ ...editingProject, demoLink: e.target.value })}
                className="input-field text-xs"
                placeholder="https://..."
              />
            </div>
          </div>

          <div className="flex gap-4 pt-4 justify-end">
            <button
              onClick={() => {
                setIsEditing(false);
                setEditingProject(null);
              }}
              className="px-4 py-2 border border-surface-300 bg-surface-100 hover:bg-surface-200 text-slate-300 rounded-xl font-medium text-xs transition-all"
            >
              Cancel
            </button>
            <button onClick={handleSave} disabled={saving} className="btn-primary px-5 py-2 text-xs font-semibold">
              {saving ? 'Saving...' : 'Save Project Details'}
            </button>
          </div>
        </div>
      ) : (
        /* Projects List */
        <div className="grid grid-cols-1 gap-4">
          {profile.projects.map((proj) => (
            <div
              key={proj.name}
              className="rounded-xl border border-surface-300/50 bg-surface-50/20 p-5 flex flex-col justify-between md:flex-row items-start md:items-center gap-4 hover:border-accent/30 transition-all"
            >
              <div className="space-y-1.5 max-w-xl">
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-slate-100 text-base">{proj.name}</h3>
                  {proj.githubSource && (
                    <span className="bg-purple-500/10 text-purple-400 text-[10px] font-medium border border-purple-500/20 rounded px-1.5 py-0.5">
                      GitHub Synced
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-400 leading-relaxed truncate-2-lines">{proj.description}</p>
                <div className="flex flex-wrap gap-1 pt-1">
                  {proj.technologies.map((t) => (
                    <span key={t} className="bg-surface-300 text-slate-300 text-[10px] rounded-md px-2 py-0.5 border border-surface-400/50">
                      {t}
                    </span>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 self-end md:self-auto pt-2 md:pt-0">
                <button
                  onClick={() => handleEditClick(proj)}
                  className="px-3 py-1.5 text-xs font-medium border border-surface-300 bg-surface-100 hover:bg-surface-200 text-slate-300 rounded-lg transition-all"
                >
                  Edit details
                </button>
                <button
                  onClick={() => handleDelete(proj.name)}
                  className="px-3 py-1.5 text-xs font-medium border border-red-500/30 bg-red-500/5 hover:bg-red-500/10 text-red-300 rounded-lg transition-all"
                >
                  Delete
                </button>
              </div>
            </div>
          ))}

          {profile.projects.length === 0 && (
            <div className="text-center py-12 rounded-xl border border-dashed border-surface-300 bg-surface-50/10">
              <p className="text-slate-400 text-sm">No projects stored in your context yet.</p>
              <p className="text-slate-500 text-xs mt-1">Sync from GitHub under Settings or add a project manually above.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
