/**
 * InterviewPilot — useOllama Hook
 *
 * Manages AI suggestion generation via Ollama:
 * - Generate coaching suggestions with error handling
 * - Health check with status tracking
 * - Loading and error states for UI feedback
 * - User-friendly error messages for common issues
 */

import { useState, useCallback } from 'react';
import type { OllamaHealthStatus, GenerationMetrics } from '../../shared/types';

interface UseOllamaReturn {
  suggestion: string;
  isGenerating: boolean;
  error: string | null;
  healthStatus: OllamaHealthStatus | null;
  metrics: GenerationMetrics | null;
  generateSuggestion: (question: string, context?: string, chatHistory?: any[]) => Promise<void>;
  checkHealth: () => Promise<OllamaHealthStatus>;
}

export function useOllama(): UseOllamaReturn {
  const [suggestion, setSuggestion] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [healthStatus, setHealthStatus] = useState<OllamaHealthStatus | null>(
    null
  );
  const [metrics, setMetrics] = useState<GenerationMetrics | null>(null);

  /** Check Ollama server connectivity and available models */
  const checkHealth = useCallback(async (): Promise<OllamaHealthStatus> => {
    try {
      const status = await window.electronAPI.checkOllamaHealth();
      setHealthStatus(status);
      return status;
    } catch (err) {
      const status: OllamaHealthStatus = {
        status: 'error',
        error: err instanceof Error ? err.message : 'Unknown error',
      };
      setHealthStatus(status);
      return status;
    }
  }, []);

  /**
   * Generate an AI coaching suggestion for the given question.
   * Translates low-level errors into user-friendly messages.
   */
  const generateSuggestion = useCallback(
    async (question: string, context?: string, chatHistory?: any[]) => {
      if (!question.trim()) return;
 
      setIsGenerating(true);
      setError(null);
      setSuggestion('');
      setMetrics(null);
 
      try {
        let accumulated = '';
        const unsubscribe = window.electronAPI.onOllamaStream((chunk: string) => {
          accumulated += chunk;
          // Strip out <think> tags for 'no-think' mode
          let displayText = accumulated;
          const thinkMatch = displayText.match(/<think>([\s\S]*?)(<\/think>|$)/);
          if (thinkMatch) {
             displayText = displayText.replace(thinkMatch[0], '').trimStart();
          }
          setSuggestion(displayText);
        });
 
        const response = await window.electronAPI.generateResponse(
          question,
          context,
          chatHistory
        );
        
        // Final cleanup of tags just in case
        let final = response.response;
        const finalThinkMatch = final.match(/<think>([\s\S]*?)<\/think>/);
        if (finalThinkMatch) final = final.replace(finalThinkMatch[0], '').trimStart();
        
        setSuggestion(final);
        if (response.metrics) {
          setMetrics(response.metrics);
        }
        unsubscribe();
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Failed to generate response';

        // Translate common errors into helpful messages
        if (
          message.includes('ECONNREFUSED') ||
          message.includes('fetch failed')
        ) {
          setError(
            'Cannot connect to Ollama. Make sure it is running (ollama serve).'
          );
        } else if (
          message.includes('model') &&
          message.includes('not found')
        ) {
          setError('Model not found. Run: ollama pull llama3.2:3b');
        } else {
          setError(message);
        }
      } finally {
        setIsGenerating(false);
      }
    },
    []
  );

  return {
    suggestion,
    isGenerating,
    error,
    healthStatus,
    metrics,
    generateSuggestion,
    checkHealth,
  };
}
