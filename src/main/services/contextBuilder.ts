import type { Profile } from '../../shared/types';
import { KnowledgeChunk } from './knowledgeService';

export type InterviewIntent = 'project' | 'behavioral' | 'career' | 'technical' | 'general';

export class ContextBuilder {
  /**
   * Detect intent of the question
   */
  detectIntent(question: string, profile: Profile): InterviewIntent {
    const q = question.toLowerCase();
    
    // 1. Project Intent: check specific project names or general "project/github/repo" keywords
    const hasProjectKeywords = q.includes('project') || q.includes('repo') || q.includes('github') || q.includes('portfolio') || q.includes('build');
    const matchedProjectName = profile.projects?.some(p => p.name && q.includes(p.name.toLowerCase()));
    
    if (hasProjectKeywords || matchedProjectName) {
      return 'project';
    }

    // 2. Behavioral Intent: STAR questions
    const behavioralKeywords = [
      'tell me about a time', 'have you ever', 'give me an example', 
      'how did you handle', 'conflict', 'challenge', 'failure', 
      'situation', 'task', 'action', 'result', 'resolved'
    ];
    if (behavioralKeywords.some(keyword => q.includes(keyword))) {
      return 'behavioral';
    }

    // 3. Career/Goals Intent
    const careerKeywords = [
      'goal', 'future', 'career', 'role', '5 years', 'short term', 'long term', 'aspires', 'interest'
    ];
    if (careerKeywords.some(keyword => q.includes(keyword))) {
      return 'career';
    }

    // 4. Technical Intent: standard tech keywords
    const techKeywords = [
      'react', 'fastapi', 'typescript', 'python', 'javascript', 'node', 'express', 'mongodb', 
      'sql', 'postgres', 'docker', 'kubernetes', 'aws', 'git', 'algorithm', 'data structure', 
      'microprocessor', 'circuit', 'embedded'
    ];
    if (techKeywords.some(keyword => q.includes(keyword))) {
      return 'technical';
    }

    return 'general';
  }

  /**
   * Build targeted context strictly within 1500 tokens (approx. 6,000 characters)
   */
  buildContext(
    question: string,
    intent: InterviewIntent,
    profile: Profile,
    vectorChunks: KnowledgeChunk[]
  ): { contextString: string; chunksCount: number } {
    let contextParts: string[] = [];
    let characterLength = 0;
    const MAX_CHARS = 6000; // ~1500 tokens

    // Helper to add context safely up to limit
    const addPart = (label: string, text: string) => {
      const part = `### ${label}\n${text}\n\n`;
      if (characterLength + part.length < MAX_CHARS) {
        contextParts.push(part);
        characterLength += part.length;
        return true;
      }
      return false;
    };

    // 1. Always add a compressed profile summary first (Candidate Summary)
    const summary = `Candidate: ${profile.name || 'Artas Yaskar'}
Education: ${profile.education || ''}
Core Skills: ${profile.skills?.slice(0, 10).join(', ') || ''}
Achievements: ${profile.achievements?.slice(0, 3).join('; ') || ''}`;
    addPart('Candidate Summary', summary);

    // 2. Add targeted resources based on intent
    const qLower = question.toLowerCase();

    if (intent === 'project' && profile.projects) {
      // Find matching project
      const matchedProj = profile.projects.find(p => p.name && (qLower.includes(p.name.toLowerCase()) || p.technologies.some(t => qLower.includes(t.toLowerCase())))) 
        || profile.projects[0]; // fallback to first project
      
      if (matchedProj) {
        const snapshot = `Project: ${matchedProj.name}
Description: ${matchedProj.description}
Problem Solved: ${matchedProj.problemSolved || ''}
Key Challenge: ${matchedProj.challenges || ''}
Solution: ${matchedProj.solutions || ''}
Technologies: ${matchedProj.technologies.join(', ')}
Result/Outcome: ${matchedProj.futureImprovements ? `Lessons learned: ${matchedProj.lessonsLearned}. Future plan: ${matchedProj.futureImprovements}` : ''}`;
        addPart('Featured Project Snapshot', snapshot);
      }
    } 
    else if (intent === 'behavioral' && profile.starStories) {
      // Find matching STAR story by tag or content
      const matchedStory = profile.starStories.find(s => s.tags.some(tag => qLower.includes(tag.toLowerCase())))
        || profile.starStories[0]; // fallback
      
      if (matchedStory) {
        const storyText = `Tags: ${matchedStory.tags.join(', ')}
Situation: ${matchedStory.situation}
Task: ${matchedStory.task}
Action: ${matchedStory.action}
Result: ${matchedStory.result}
Reflection: ${matchedStory.reflection}`;
        addPart('Grounded STAR Story', storyText);
      }
    } 
    else if (intent === 'career' && profile.careerGoals) {
      const goals = `Short-Term: ${profile.careerGoals.shortTerm}
Long-Term: ${profile.careerGoals.longTerm}
Target Roles: ${profile.careerGoals.targetRoles.join(', ')}
Preferred Technologies: ${profile.careerGoals.preferredTech.join(', ')}`;
      addPart('Career Goals', goals);
    }
    else if (intent === 'technical' && profile.skillsMatrix) {
      // Fetch skills match confidence levels
      const relevantSkills = profile.skillsMatrix
        .filter(s => qLower.includes(s.skillName.toLowerCase()))
        .map(s => `${s.skillName}: Confidence ${s.confidence}/10`)
        .join(', ');
      
      if (relevantSkills) {
        addPart('Verified Skill Confidence Levels', relevantSkills);
      }
    }

    // 3. Finally, fill the remaining budget with the top vector chunks
    let loadedChunks = 0;
    for (const chunk of vectorChunks) {
      // Avoid duplication if it is a projects/STAR story we already added in targeted section
      if (intent === 'project' && chunk.source === 'project') continue;
      if (intent === 'behavioral' && chunk.source === 'star_story') continue;

      const chunkText = `Source: ${chunk.source}\nContent: ${chunk.content}`;
      if (addPart(`Knowledge Passage ${loadedChunks + 1}`, chunkText)) {
        loadedChunks++;
      } else {
        break; // exceed limit
      }
    }

    return {
      contextString: contextParts.join('').trim(),
      chunksCount: loadedChunks + 1 // including summary
    };
  }
}
